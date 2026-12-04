// Estado do projeto em SQLite (node:sqlite, embutido no Node 24 — sem build nativo).
// SQLite e nao JSON porque um projeto real tem dezenas de milhares de marcadores e
// linhas de transcricao: reescrever um JSON inteiro a cada autosave trava a UI e
// corrompe o arquivo se a energia cair no meio da escrita.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS sources (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  path           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  duration_s     REAL NOT NULL DEFAULT 0,
  fps            REAL,
  width          INTEGER,
  height         INTEGER,
  start_timecode TEXT NOT NULL DEFAULT '00:00:00:00',
  size_bytes     INTEGER NOT NULL DEFAULT 0,
  proxy_path     TEXT,
  thumbs_path    TEXT,
  status         TEXT NOT NULL DEFAULT 'novo',
  progress       REAL NOT NULL DEFAULT 0,
  stage          TEXT,
  error          TEXT,
  probe_json     TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tracks (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id    INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,
  stream_index INTEGER NOT NULL,
  ord          INTEGER NOT NULL,
  label        TEXT NOT NULL,
  channels     INTEGER NOT NULL DEFAULT 1,
  sample_rate  INTEGER NOT NULL DEFAULT 48000,
  peaks_path   TEXT,
  audio_path   TEXT,
  nav          INTEGER NOT NULL DEFAULT 1,
  transc_status    TEXT NOT NULL DEFAULT 'nao',
  transc_progresso REAL NOT NULL DEFAULT 0,
  transc_erro      TEXT,
  idioma           TEXT,
  gain_db      REAL NOT NULL DEFAULT 0,
  muted        INTEGER NOT NULL DEFAULT 0,
  solo         INTEGER NOT NULL DEFAULT 0,
  color        TEXT,
  UNIQUE (source_id, kind, stream_index)
);

-- Biblioteca: o indice de midia do computador.
--
-- Separada da tabela sources de proposito: sources e o que voce esta revisando,
-- com proxy e picos em disco; a biblioteca e so um catalogo do que existe nas
-- pastas, barato de manter. Um arquivo pode estar na biblioteca sem nunca ter
-- virado uma fonte — que e o caso da esmagadora maioria.
CREATE TABLE IF NOT EXISTS pastas (
  caminho   TEXT PRIMARY KEY,
  adicionada TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS biblioteca (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  caminho    TEXT NOT NULL UNIQUE,
  nome       TEXT NOT NULL,
  pasta      TEXT NOT NULL,
  ext        TEXT NOT NULL,
  tipo       TEXT NOT NULL,              -- 'video' | 'audio'
  tamanho    INTEGER NOT NULL DEFAULT 0,
  modificado REAL NOT NULL DEFAULT 0,    -- mtimeMs: muda -> miniatura refeita
  duracao    REAL,
  largura    INTEGER,
  altura     INTEGER,
  faixas_audio INTEGER,
  poster     TEXT,
  sondado    INTEGER NOT NULL DEFAULT 0, -- ja passou pelo ffprobe?
  ausente    INTEGER NOT NULL DEFAULT 0, -- sumiu do disco na ultima varredura
  visto_em   TEXT,                       -- ultima vez aberto no app
  favorito   INTEGER NOT NULL DEFAULT 0,
  revisado   INTEGER NOT NULL DEFAULT 0,
  criado_em  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bib_pasta ON biblioteca(pasta, nome);
CREATE INDEX IF NOT EXISTS idx_bib_visto ON biblioteca(visto_em DESC);
CREATE INDEX IF NOT EXISTS idx_bib_mod ON biblioteca(modificado DESC);

-- Historico de operacoes que mexeram em disco, pra poder desfazer o ultimo lote.
-- Mover e renomear sao as unicas coisas que este app faz nos SEUS arquivos;
-- fazer isso sem volta seria irresponsavel.
CREATE TABLE IF NOT EXISTS operacoes (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  tipo     TEXT NOT NULL,
  quando   TEXT NOT NULL DEFAULT (datetime('now')),
  desfeita INTEGER NOT NULL DEFAULT 0,
  passos   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transcricao (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id  INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  ord       INTEGER NOT NULL,
  t_in      REAL NOT NULL,
  t_out     REAL NOT NULL,
  texto     TEXT NOT NULL,
  palavras  TEXT
);
CREATE INDEX IF NOT EXISTS idx_transc_faixa ON transcricao(track_id, t_in);
CREATE INDEX IF NOT EXISTS idx_transc_fonte ON transcricao(source_id, t_in);

-- Busca textual. O modo remove_diacritics 2 faz "acao" encontrar "ação", que em
-- portugues e a diferenca entre a busca servir e nao servir.
CREATE VIRTUAL TABLE IF NOT EXISTS transcricao_fts USING fts5(
  texto, content='transcricao', content_rowid='id',
  tokenize="unicode61 remove_diacritics 2"
);
CREATE TRIGGER IF NOT EXISTS transcricao_inseriu AFTER INSERT ON transcricao BEGIN
  INSERT INTO transcricao_fts(rowid, texto) VALUES (new.id, new.texto);
END;
CREATE TRIGGER IF NOT EXISTS transcricao_apagou AFTER DELETE ON transcricao BEGIN
  INSERT INTO transcricao_fts(transcricao_fts, rowid, texto)
    VALUES ('delete', old.id, old.texto);
END;

CREATE TABLE IF NOT EXISTS markers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id  INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  track_id   INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
  t_in       REAL NOT NULL,
  t_out      REAL,
  text       TEXT NOT NULL DEFAULT '',
  comment    TEXT NOT NULL DEFAULT '',
  color      TEXT NOT NULL DEFAULT 'amarelo',
  kind       TEXT NOT NULL DEFAULT 'log',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_markers_pos ON markers(source_id, t_in);

-- Roteiros: o texto do vídeo, escrito em blocos, ligado aos vídeos de onde
-- ele sai. Os blocos ficam num JSON só porque o roteiro é um documento — é
-- lido e gravado inteiro, nunca consultado bloco a bloco.
CREATE TABLE IF NOT EXISTS roteiros (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  titulo        TEXT NOT NULL DEFAULT 'Roteiro sem título',
  blocos        TEXT NOT NULL DEFAULT '[]',
  criado_em     TEXT NOT NULL DEFAULT (datetime('now')),
  atualizado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS roteiro_fontes (
  roteiro_id INTEGER NOT NULL REFERENCES roteiros(id) ON DELETE CASCADE,
  source_id  INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  ord        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (roteiro_id, source_id)
);

`;

let db = null;
let dbFile = null;

/**
 * Colunas acrescentadas depois que ja existiam projetos salvos.
 * `CREATE TABLE IF NOT EXISTS` nao mexe numa tabela que ja existe, entao sem isto
 * um banco antigo continuaria sem a coluna e toda consulta quebraria.
 */
const MIGRACOES = [
  ['tracks', 'nav', 'INTEGER NOT NULL DEFAULT 1'],
  ['tracks', 'transc_status', "TEXT NOT NULL DEFAULT 'nao'"],
  ['tracks', 'transc_progresso', 'REAL NOT NULL DEFAULT 0'],
  ['tracks', 'transc_erro', 'TEXT'],
  ['tracks', 'idioma', 'TEXT'],
  ['biblioteca', 'favorito', 'INTEGER NOT NULL DEFAULT 0'],
  ['biblioteca', 'revisado', 'INTEGER NOT NULL DEFAULT 0'],
  // Vitrine da pagina inicial: quais videos aparecem em destaque la em cima.
  ['biblioteca', 'destaque', 'INTEGER NOT NULL DEFAULT 0'],
  ['biblioteca', 'destaque_em', 'TEXT'],
  // Triagem: o que voce decidiu sobre a gravacao depois de assistir.
  // NULL = ainda nao julgada.
  ['biblioteca', 'veredito', 'TEXT'],
  ['biblioteca', 'veredito_em', 'TEXT'],
  // Roteiro: a solucao aponta pro problema que ela responde. E o vinculo que
  // transforma uma lista de marcacoes numa estrutura problema -> solucao.
  ['markers', 'pai_id', 'INTEGER'],
  // De onde a marcacao veio: 'manual' (voce, no video) ou 'transcricao'
  // (selecionando o texto). A transcricao erra; isto deixa separar uma da outra.
  ['markers', 'origem', "TEXT NOT NULL DEFAULT 'manual'"],
];

function migrar(d) {
  for (const [tabela, coluna, tipo] of MIGRACOES) {
    const existe = d.prepare(`PRAGMA table_info(${tabela})`).all()
      .some((c) => c.name === coluna);
    if (!existe) d.exec(`ALTER TABLE ${tabela} ADD COLUMN ${coluna} ${tipo}`);
  }
}

export function open(file) {
  if (db) db.close();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec(SCHEMA);
  migrar(db);
  dbFile = file;
  return db;
}

/** Fecha o banco. O WAL segura arquivos abertos; sem isto, apagar o diretorio
 *  do projeto falha com EBUSY no Windows. */
export function fechar() {
  if (db) { db.close(); db = null; }
}

export function handle() {
  if (!db) throw new Error('banco nao aberto');
  return db;
}

export const dbPath = () => dbFile;

/** node:sqlite devolve rowid como BigInt em alguns casos; normaliza pra Number. */
const rid = (r) => Number(r.lastInsertRowid);

// ---------------------------------------------------------------- sources

export function upsertSource(row) {
  const d = handle();
  const existing = d.prepare('SELECT id FROM sources WHERE path = ?').get(row.path);
  if (existing) {
    d.prepare(`UPDATE sources SET name=?, duration_s=?, fps=?, width=?, height=?,
               start_timecode=?, size_bytes=?, probe_json=? WHERE id=?`)
      .run(row.name, row.duration_s, row.fps, row.width, row.height,
           row.start_timecode, row.size_bytes, row.probe_json, existing.id);
    return Number(existing.id);
  }
  const r = d.prepare(`INSERT INTO sources
      (path, name, duration_s, fps, width, height, start_timecode, size_bytes, probe_json)
      VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(row.path, row.name, row.duration_s, row.fps, row.width, row.height,
         row.start_timecode, row.size_bytes, row.probe_json);
  return rid(r);
}

export const getSource = (id) => handle().prepare('SELECT * FROM sources WHERE id=?').get(id);
export const listSources = () => handle().prepare('SELECT * FROM sources ORDER BY id DESC').all();

export function setSourceStatus(id, { status, progress, stage, error }) {
  const cur = getSource(id);
  if (!cur) return;
  handle().prepare('UPDATE sources SET status=?, progress=?, stage=?, error=? WHERE id=?')
    .run(status ?? cur.status, progress ?? cur.progress, stage ?? cur.stage,
         error ?? cur.error, id);
}

export function setSourceAssets(id, { proxy_path, thumbs_path }) {
  const cur = getSource(id);
  handle().prepare('UPDATE sources SET proxy_path=?, thumbs_path=? WHERE id=?')
    .run(proxy_path ?? cur.proxy_path, thumbs_path ?? cur.thumbs_path, id);
}

/**
 * Esquece os arquivos derivados que foram apagados do cache.
 *
 * `setSourceAssets` nao serve aqui: ele usa `?? atual`, entao passar null
 * mantem o valor. Apagar o proxy do disco e deixar o caminho no banco faria o
 * app oferecer uma qualidade que nao existe mais.
 */
export function limparAssets(id, { proxy = false, thumbs = false } = {}) {
  const campos = [];
  if (proxy) campos.push('proxy_path=NULL');
  if (thumbs) campos.push('thumbs_path=NULL');
  if (!campos.length) return;
  handle().prepare(`UPDATE sources SET ${campos.join(', ')} WHERE id=?`).run(id);
}

export function limparAssetsDaFaixa(id, { picos = false, audio = false } = {}) {
  const campos = [];
  if (picos) campos.push('peaks_path=NULL');
  if (audio) campos.push('audio_path=NULL');
  if (!campos.length) return;
  handle().prepare(`UPDATE tracks SET ${campos.join(', ')} WHERE id=?`).run(id);
}

export function deleteSource(id) {
  handle().prepare('DELETE FROM sources WHERE id=?').run(id);
}

// ---------------------------------------------------------------- tracks

export function upsertTrack(t) {
  const d = handle();
  const ex = d.prepare('SELECT id FROM tracks WHERE source_id=? AND kind=? AND stream_index=?')
    .get(t.source_id, t.kind, t.stream_index);
  if (ex) {
    // `label` de proposito fora do UPDATE: se voce renomeou a faixa para
    // "Mic do convidado", reprocessar o arquivo nao pode devolver ela pra
    // "Faixa 2". O nome e seu; o resto vem do arquivo.
    d.prepare('UPDATE tracks SET ord=?, channels=?, sample_rate=?, color=? WHERE id=?')
      .run(t.ord, t.channels, t.sample_rate, t.color ?? null, ex.id);
    return Number(ex.id);
  }
  const r = d.prepare(`INSERT INTO tracks
      (source_id, kind, stream_index, ord, label, channels, sample_rate, color)
      VALUES (?,?,?,?,?,?,?,?)`)
    .run(t.source_id, t.kind, t.stream_index, t.ord, t.label,
         t.channels, t.sample_rate, t.color ?? null);
  return rid(r);
}

export const listTracks = (sourceId) =>
  handle().prepare('SELECT * FROM tracks WHERE source_id=? ORDER BY kind DESC, ord').all(sourceId);

export const setTrackAssets = (id, { peaks_path, audio_path }) => {
  const cur = handle().prepare('SELECT * FROM tracks WHERE id=?').get(id);
  handle().prepare('UPDATE tracks SET peaks_path=?, audio_path=? WHERE id=?')
    .run(peaks_path ?? cur.peaks_path, audio_path ?? cur.audio_path, id);
};

export function updateTrack(id, patch) {
  const d = handle();
  const cur = d.prepare('SELECT * FROM tracks WHERE id=?').get(id);
  if (!cur) return null;
  const next = { ...cur, ...patch };
  d.prepare('UPDATE tracks SET label=?, gain_db=?, muted=?, solo=?, color=?, nav=? WHERE id=?')
    .run(next.label, next.gain_db, next.muted ? 1 : 0, next.solo ? 1 : 0, next.color,
         next.nav ? 1 : 0, id);
  return d.prepare('SELECT * FROM tracks WHERE id=?').get(id);
}

// ---------------------------------------------------------------- markers

/**
 * Os papeis de uma marcacao, e a cor de cada um.
 *
 * O vocabulario e o do roteiro que o David escreve: a meta do video, os
 * problemas que aparecem no caminho, o que resolveu e o que foi tentado e nao
 * resolveu. `log` e a marcacao solta, sem papel — continua existindo.
 */
export const PAPEIS = {
  meta: { rotulo: 'Meta', cor: 'azul' },
  problema: { rotulo: 'Problema', cor: 'vermelho' },
  solucao: { rotulo: 'Solução', cor: 'verde' },
  tentativa: { rotulo: 'Tentativa', cor: 'ambar' },
  contexto: { rotulo: 'Contexto', cor: 'roxo' },
  log: { rotulo: 'Marcação', cor: 'amarelo' },
};

/**
 * O ultimo problema que ainda nao foi resolvido, antes de `t`.
 *
 * E o que faz apertar S enquanto assiste bastar: a solucao se liga sozinha ao
 * problema que estava em aberto. Uma `tentativa` NAO fecha o problema — foi
 * justamente isso que voce descreveu, "esse problema nao resolveu".
 */
export function ultimoProblemaAberto(sourceId, t, origem = 'manual') {
  // So dentro da mesma origem: se as marcacoes da transcricao estao escondidas
  // (porque podem estar erradas), uma solucao sua nao pode ir se pendurar num
  // problema que voce nem esta vendo.
  return handle().prepare(`
    SELECT m.* FROM markers m
    WHERE m.source_id = ? AND m.kind = 'problema' AND m.t_in <= ?
      AND COALESCE(m.origem, 'manual') = ?
      AND NOT EXISTS (
        SELECT 1 FROM markers f
        WHERE f.pai_id = m.id AND f.kind = 'solucao')
    ORDER BY m.t_in DESC LIMIT 1`).get(sourceId, t, origem) ?? null;
}

export function addMarker(m) {
  const kind = m.kind ?? 'log';
  // A cor vem do papel, a menos que alguem peca outra: o roteiro se le pela cor
  // na regua, e cor escolhida a esmo quebraria essa leitura.
  const cor = m.color ?? PAPEIS[kind]?.cor ?? 'amarelo';
  // `solucao` e `tentativa` procuram sozinhas o problema em aberto.
  const origem = m.origem === 'transcricao' ? 'transcricao' : 'manual';
  const pai = m.pai_id !== undefined ? m.pai_id
    : ((kind === 'solucao' || kind === 'tentativa')
      ? (ultimoProblemaAberto(m.source_id, m.t_in, origem)?.id ?? null)
      : null);

  const r = handle().prepare(`INSERT INTO markers
      (source_id, track_id, t_in, t_out, text, comment, color, kind, pai_id, origem)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(m.source_id, m.track_id ?? null, m.t_in, m.t_out ?? null,
         m.text ?? '', m.comment ?? '', cor, kind, pai, origem);
  return getMarker(rid(r));
}

export const getMarker = (id) => handle().prepare('SELECT * FROM markers WHERE id=?').get(id);

export const listMarkers = (sourceId) =>
  handle().prepare('SELECT * FROM markers WHERE source_id=? ORDER BY t_in, id').all(sourceId);

export function updateMarker(id, patch) {
  const cur = getMarker(id);
  if (!cur) return null;
  const n = { ...cur, ...patch };
  handle().prepare(`UPDATE markers SET t_in=?, t_out=?, text=?, comment=?, color=?, kind=?,
                    track_id=?, pai_id=?, updated_at=datetime('now') WHERE id=?`)
    .run(n.t_in, n.t_out, n.text, n.comment, n.color, n.kind, n.track_id,
         n.pai_id ?? null, id);
  return getMarker(id);
}

export const deleteMarker = (id) =>
  handle().prepare('DELETE FROM markers WHERE id=?').run(id);


// ------------------------------------------------------------ biblioteca

export const listarPastas = () =>
  handle().prepare('SELECT * FROM pastas ORDER BY caminho').all();

export const adicionarPasta = (caminho) =>
  handle().prepare('INSERT OR IGNORE INTO pastas (caminho) VALUES (?)').run(caminho);

export function removerPasta(caminho) {
  const d = handle();
  d.prepare('DELETE FROM pastas WHERE caminho=?').run(caminho);
  // Tira da biblioteca o que vivia sob essa pasta, mas nao toca em disco.
  d.prepare('DELETE FROM biblioteca WHERE caminho LIKE ?').run(`${caminho}%`);
}

/**
 * Insere ou atualiza um arquivo do catalogo.
 * Se o arquivo mudou (mtime), invalida a sondagem e a miniatura — senao a grade
 * mostraria o quadro de uma versao que nao existe mais.
 */
export function upsertMidia(m) {
  const d = handle();
  const atual = d.prepare('SELECT id, modificado FROM biblioteca WHERE caminho=?').get(m.caminho);
  if (atual) {
    const mudou = Math.abs(Number(atual.modificado) - m.modificado) > 1;
    d.prepare(`UPDATE biblioteca SET nome=?, pasta=?, ext=?, tipo=?, tamanho=?,
               modificado=?, ausente=0${mudou ? ', sondado=0, poster=NULL' : ''} WHERE id=?`)
      .run(m.nome, m.pasta, m.ext, m.tipo, m.tamanho, m.modificado, atual.id);
    return Number(atual.id);
  }
  const r = d.prepare(`INSERT INTO biblioteca
      (caminho, nome, pasta, ext, tipo, tamanho, modificado)
      VALUES (?,?,?,?,?,?,?)`)
    .run(m.caminho, m.nome, m.pasta, m.ext, m.tipo, m.tamanho, m.modificado);
  return Number(r.lastInsertRowid);
}

export const getMidia = (id) =>
  handle().prepare('SELECT * FROM biblioteca WHERE id=?').get(id);

export const getMidiaPorCaminho = (caminho) =>
  handle().prepare('SELECT * FROM biblioteca WHERE caminho=?').get(caminho);

export function setSondagem(id, s) {
  handle().prepare(`UPDATE biblioteca SET duracao=?, largura=?, altura=?,
                    faixas_audio=?, sondado=1 WHERE id=?`)
    .run(s.duracao ?? null, s.largura ?? null, s.altura ?? null,
         s.faixas_audio ?? null, id);
}

export const setPoster = (id, caminho) =>
  handle().prepare('UPDATE biblioteca SET poster=? WHERE id=?').run(caminho, id);

export const VEREDITOS = new Set(['usar', 'talvez', 'descartar']);

/**
 * O veredito da triagem. `null` apaga — e desfazer um julgamento tem que ser
 * tao barato quanto dar um, senao ninguem julga com confianca.
 */
export function setVeredito(id, valor) {
  if (valor !== null && !VEREDITOS.has(valor)) throw new Error('veredito invalido');
  handle().prepare(`UPDATE biblioteca
    SET veredito=?, veredito_em=${valor ? "datetime('now')" : 'NULL'} WHERE id=?`)
    .run(valor, id);
  return getMidia(id);
}

/** Quantos em cada veredito — e o que a barra da biblioteca mostra. */
export const contarVereditos = () => {
  const d = handle();
  const linhas = d.prepare(`SELECT COALESCE(veredito,'semVeredito') v, COUNT(*) n
    FROM biblioteca WHERE ausente=0 GROUP BY v`).all();
  return Object.fromEntries(linhas.map((l) => [l.v, l.n]));
};

const SINALIZADORES = new Set(['favorito', 'revisado', 'destaque']);

export function setSinalizador(id, campo, valor) {
  if (!SINALIZADORES.has(campo)) throw new Error('campo invalido');
  handle().prepare(`UPDATE biblioteca SET ${campo}=? WHERE id=?`).run(valor ? 1 : 0, id);
  // A vitrine mostra os destaques na ordem em que foram escolhidos, nao na
  // ordem em que os arquivos foram gravados: quem destaca esta montando uma
  // fileira, e a fileira e dele.
  if (campo === 'destaque') {
    handle().prepare(`UPDATE biblioteca SET destaque_em=${valor ? "datetime('now')" : 'NULL'} WHERE id=?`)
      .run(id);
  }
  return getMidia(id);
}

/** Os videos escolhidos pra vitrine, na ordem em que foram escolhidos. */
export const listarDestaques = (limite = 8) => handle().prepare(`
  SELECT * FROM biblioteca
  WHERE destaque=1 AND ausente=0
  ORDER BY destaque_em DESC
  LIMIT ?`).all(limite);

/**
 * Registra que um arquivo mudou de lugar ou de nome.
 *
 * Atualiza a biblioteca E a tabela sources: se o arquivo ja foi aberto pra
 * revisao, o caminho guardado la apontaria pro vazio depois da mudanca, e o
 * proxy, os marcadores e a transcricao ficariam orfaos de um arquivo que existe.
 */
export function reapontarArquivo(deCaminho, paraCaminho) {
  const d = handle();
  const pasta = path.dirname(paraCaminho);
  const nome = path.parse(paraCaminho).name;
  d.prepare('UPDATE biblioteca SET caminho=?, pasta=?, nome=? WHERE caminho=?')
    .run(paraCaminho, pasta, nome, deCaminho);
  d.prepare('UPDATE sources SET path=?, name=? WHERE path=?')
    .run(paraCaminho, path.basename(paraCaminho), deCaminho);
}

export function registrarOperacao(tipo, passos) {
  const r = handle().prepare('INSERT INTO operacoes (tipo, passos) VALUES (?,?)')
    .run(tipo, JSON.stringify(passos));
  return rid(r);
}

export const ultimaOperacao = () =>
  handle().prepare('SELECT * FROM operacoes WHERE desfeita=0 ORDER BY id DESC LIMIT 1').get();

export const marcarDesfeita = (id) =>
  handle().prepare('UPDATE operacoes SET desfeita=1 WHERE id=?').run(id);

export const marcarVisto = (caminho) =>
  handle().prepare("UPDATE biblioteca SET visto_em=datetime('now') WHERE caminho=?").run(caminho);

/**
 * Tira o arquivo do catálogo porque ele não existe mais em disco.
 *
 * Diferente de `marcarAusentes`: aquilo é "sumiu da última varredura, talvez o
 * HD externo esteja desconectado". Isto é "eu apaguei" — a linha vai embora.
 */
export function removerMidiaPorCaminho(caminho) {
  const d = handle();
  d.prepare('DELETE FROM biblioteca WHERE caminho=?').run(caminho);
  // A fonte (se existir) some junto: o cache dela vira órfão e aparece no
  // painel de espaço pra ser recuperado.
  d.prepare('DELETE FROM sources WHERE path=?').run(caminho);
}

export const marcarAusentes = (pasta) =>
  handle().prepare('UPDATE biblioteca SET ausente=1 WHERE pasta LIKE ?').run(`${pasta}%`);

/**
 * Grade da inicial.
 *
 * `recursivo: false` mostra so os arquivos DIRETAMENTE na pasta — e o que faz
 * navegar por pastas significar alguma coisa. Com `true`, tudo que estiver
 * abaixo dela entra junto.
 */
export function listarMidia({
  q = '', pasta = '', ordem = 'modificado', dir = 'desc',
  limite = 120, offset = 0, recursivo = true,
  tipo = '', veredito = '', marca = '',
  filtro = '',
} = {}) {
  const cond = ['ausente = 0'];
  const args = [];

  // Tres eixos independentes, somados com E.
  //
  // Antes era um `filtro` so, e por isso "so video" e "ainda nao julguei" se
  // excluiam — justamente a pergunta que a triagem faz o tempo todo. Cada
  // pergunta e de uma natureza diferente: o QUE o arquivo e, o que voce DECIDIU
  // sobre ele, e como voce o MARCOU. Elas nao disputam o mesmo controle.
  if (tipo === 'video' || tipo === 'audio') { cond.push('tipo = ?'); args.push(tipo); }
  else if (tipo.startsWith('.')) { cond.push('ext = ?'); args.push(tipo); }

  if (veredito === 'semVeredito') cond.push('veredito IS NULL');
  else if (VEREDITOS.has(veredito)) { cond.push('veredito = ?'); args.push(veredito); }

  if (marca === 'favoritos') cond.push('favorito = 1');
  else if (marca === 'destaques') cond.push('destaque = 1');
  else if (marca === 'naoRevisados') cond.push('revisado = 0');
  else if (marca === 'revisados') cond.push('revisado = 1');

  // `filtro` continua valendo pra quem chama de fora da grade (e pra nao
  // quebrar um link antigo): e o mesmo vocabulario, num eixo so.
  if (filtro === 'favoritos') cond.push('favorito = 1');
  if (filtro === 'destaques') cond.push('destaque = 1');
  if (filtro === 'semVeredito') cond.push('veredito IS NULL');
  if (VEREDITOS.has(filtro)) { cond.push('veredito = ?'); args.push(filtro); }
  if (filtro === 'naoRevisados') cond.push('revisado = 0');
  if (filtro === 'revisados') cond.push('revisado = 1');
  if (filtro === 'video' || filtro === 'audio') { cond.push('tipo = ?'); args.push(filtro); }
  if (filtro.startsWith('.')) { cond.push('ext = ?'); args.push(filtro); }
  if (q) { cond.push('nome LIKE ?'); args.push(`%${q}%`); }
  if (pasta) {
    if (recursivo) { cond.push('pasta LIKE ?'); args.push(`${pasta}%`); }
    else { cond.push('pasta = ?'); args.push(pasta); }
  }
  if (ordem === 'vistos') cond.push('visto_em IS NOT NULL');

  // Coluna e direcao separadas: a visao de detalhes precisa inverter qualquer
  // coluna ao clicar no cabecalho, como todo gerenciador de arquivos faz.
  const COLUNAS = {
    vistos: 'visto_em',
    modificado: 'modificado',
    nome: 'nome COLLATE NOCASE',
    duracao: 'duracao',
    tamanho: 'tamanho',
    ext: 'ext',
    faixas: 'faixas_audio',
    pasta: 'pasta COLLATE NOCASE',
  };
  // Compatibilidade: "antigos" era um valor proprio antes de existir direcao.
  const coluna = COLUNAS[ordem === 'antigos' ? 'modificado' : ordem] ?? COLUNAS.modificado;
  const sentido = ordem === 'antigos' ? 'ASC' : (String(dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC');
  // NULLS LAST pra duracao e faixas: arquivo ainda nao sondado nao pode
  // encabecar a lista so por nao ter valor.
  const ordenar = `${coluna} ${sentido} NULLS LAST`;

  args.push(limite, offset);
  return handle().prepare(`SELECT * FROM biblioteca WHERE ${cond.join(' AND ')}
    ORDER BY ${ordenar} LIMIT ? OFFSET ?`).all(...args);
}

/**
 * Subpastas imediatas de um caminho, com quantos arquivos cada uma guarda
 * (contando o que esta aninhado mais fundo).
 *
 * Sai do proprio catalogo, sem tocar o disco: a tabela ja sabe a pasta de cada
 * arquivo, entao e so agrupar pelo primeiro trecho do caminho relativo.
 */
/**
 * As pastas registradas, com quantos arquivos cada uma tem.
 *
 * É o que a página inicial mostra pra se entrar em algum lugar. Antes a porta
 * de entrada era o botão "Tudo", que listava o acervo inteiro; sem ele, as
 * raízes precisam ser clicáveis.
 */
export function raizesComContagem() {
  const d = handle();
  return listarPastas().map((p) => ({
    caminho: p.caminho,
    nome: p.caminho.split(/[\\/]/).filter(Boolean).pop() || p.caminho,
    arquivos: d.prepare('SELECT COUNT(*) n FROM biblioteca WHERE ausente=0 AND pasta LIKE ?')
      .get(`${p.caminho}%`).n,
    raiz: true,
  })).filter((p) => p.arquivos > 0);
}

export function subpastasDe(base, sep = '\\') {
  const linhas = handle().prepare(
    `SELECT pasta, COUNT(*) AS n FROM biblioteca
     WHERE ausente = 0 AND pasta LIKE ? GROUP BY pasta`).all(`${base}%`);

  const filhas = new Map();
  let diretos = 0;
  for (const l of linhas) {
    if (l.pasta === base) { diretos = Number(l.n); continue; }
    const rel = l.pasta.slice(base.length).replace(/^[\\/]+/, '');
    if (!rel) { diretos = Number(l.n); continue; }
    const primeiro = rel.split(/[\\/]/)[0];
    const caminho = base.replace(/[\\/]+$/, '') + sep + primeiro;
    filhas.set(caminho, (filhas.get(caminho) ?? 0) + Number(l.n));
  }

  return {
    diretos,
    subpastas: [...filhas.entries()]
      .map(([caminho, arquivos]) => ({ caminho, nome: caminho.split(/[\\/]/).pop(), arquivos }))
      .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')),
  };
}

/** Formatos presentes na biblioteca, pra montar os filtros sem chutar. */
export const formatosExistentes = () =>
  handle().prepare(`SELECT ext, tipo, COUNT(*) AS n FROM biblioteca
    WHERE ausente = 0 GROUP BY ext ORDER BY n DESC`).all();

export function contarMidia() {
  const d = handle();
  return {
    total: d.prepare('SELECT COUNT(*) AS n FROM biblioteca WHERE ausente=0').get().n,
    vistos: d.prepare('SELECT COUNT(*) AS n FROM biblioteca WHERE visto_em IS NOT NULL AND ausente=0').get().n,
    semPoster: d.prepare("SELECT COUNT(*) AS n FROM biblioteca WHERE poster IS NULL AND tipo='video' AND ausente=0").get().n,
  };
}

// ------------------------------------------------------------ transcricao

export const getTrack = (id) =>
  handle().prepare('SELECT * FROM tracks WHERE id=?').get(id);

/**
 * Desfaz estados de transcricao que ficaram no ar.
 *
 * A fila vive na memoria do servidor: se ele cai (ou e reiniciado) no meio de uma
 * faixa, o processo Python morre junto mas a linha no banco continua dizendo
 * "transcrevendo" — e a faixa fica travada nesse estado para sempre, sem nada
 * rodando. Na subida, qualquer estado em curso volta para "nao".
 */
export function limparTranscricoesInterrompidas() {
  const r = handle().prepare(`UPDATE tracks SET transc_status='nao', transc_progresso=0
    WHERE transc_status IN ('na fila','carregando modelo','transcrevendo')`).run();
  return Number(r.changes);
}

export function setTranscStatus(id, { status, progresso, erro, idioma }) {
  const cur = getTrack(id);
  if (!cur) return;
  handle().prepare(`UPDATE tracks SET transc_status=?, transc_progresso=?,
                    transc_erro=?, idioma=? WHERE id=?`)
    .run(status ?? cur.transc_status, progresso ?? cur.transc_progresso,
         erro === undefined ? cur.transc_erro : erro,
         idioma ?? cur.idioma, id);
}

/** Substitui a transcricao inteira da faixa, numa transacao so. */
export function gravarTranscricao(trackId, sourceId, segmentos) {
  const d = handle();
  d.exec('BEGIN');
  try {
    d.prepare('DELETE FROM transcricao WHERE track_id=?').run(trackId);
    const ins = d.prepare(`INSERT INTO transcricao
      (track_id, source_id, ord, t_in, t_out, texto, palavras)
      VALUES (?,?,?,?,?,?,?)`);
    segmentos.forEach((s, i) => {
      ins.run(trackId, sourceId, i, s.de, s.ate, s.texto,
        s.palavras?.length ? JSON.stringify(s.palavras) : null);
    });
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
  return segmentos.length;
}

export const contarTranscricao = (sourceId) =>
  handle().prepare('SELECT COUNT(*) AS n FROM transcricao WHERE source_id=?').get(sourceId).n;

// Teto alto: o painel agora pede a transcrição INTEIRA de uma vez. 4.000
// cortava uma gravação longa no meio (10 h de conversa passam disso).
export const trechosNaJanela = (sourceId, de, ate, limite = 60000) =>
  handle().prepare(`SELECT id, track_id, t_in, t_out, texto FROM transcricao
                    WHERE source_id=? AND t_out >= ? AND t_in <= ?
                    ORDER BY t_in LIMIT ?`).all(sourceId, de, ate, limite);

export const palavrasDoTrecho = (id) =>
  handle().prepare('SELECT palavras FROM transcricao WHERE id=?').get(id);

/** Busca textual; devolve os trechos em ordem de tempo, nao de relevancia. */
/**
 * Busca nas falas de TODOS os arquivos transcritos — o Ctrl+F da gameplay.
 *
 * A pergunta que isto responde é "em qual das gravações eu falei aquilo?",
 * que a busca por arquivo não alcança: ela exige saber o arquivo antes.
 * Ordena por arquivo e, dentro dele, pelo tempo, pra os resultados de uma
 * mesma gravação saírem juntos e em sequência.
 */
export function buscarNoAcervo(consulta, fontesValidas, limite = 300) {
  // `fontesValidas` filtra ANTES do limite, não depois. Filtrar depois fazia um
  // arquivo apagado do disco, mas ainda transcrito no banco, ocupar todas as
  // vagas: "não" dava 977 no índice e zero na tela, porque os 300 primeiros
  // eram de uma gravação de 4h55 que já não existia.
  if (!fontesValidas.length) return [];
  const lugares = fontesValidas.map(() => '?').join(',');
  // Teto POR ARQUIVO, além do teto geral. Só o geral fazia uma palavra comum
  // encher as vagas todas com o primeiro arquivo em ordem alfabética — e a
  // pergunta "em qual gravação eu disse isso?" ficava sem resposta justamente
  // quando a palavra aparece em muitas. `no_arquivo` traz o total real de cada
  // um, pra a tela dizer quantas vezes foi, não quantas coube mostrar.
  return handle().prepare(`
    SELECT * FROM (
      SELECT t.id, t.source_id, t.track_id, t.t_in, t.t_out, t.texto,
             s.name AS arquivo, s.path AS caminho, s.duration_s AS duracao,
             k.label AS faixa, k.color AS cor,
             ROW_NUMBER() OVER (PARTITION BY t.source_id ORDER BY t.t_in) AS ordem,
             COUNT(*) OVER (PARTITION BY t.source_id) AS no_arquivo
      FROM transcricao_fts f
      JOIN transcricao t ON t.id = f.rowid
      JOIN sources s ON s.id = t.source_id
      LEFT JOIN tracks k ON k.id = t.track_id
      WHERE f.transcricao_fts MATCH ? AND t.source_id IN (${lugares})
    )
    WHERE ordem <= ?
    ORDER BY no_arquivo DESC, arquivo, t_in
    LIMIT ?`).all(consulta, ...fontesValidas, POR_ARQUIVO_BUSCA, limite);
}

const POR_ARQUIVO_BUSCA = 40;

/** As fontes que têm transcrição, com o caminho — pra checar o disco uma vez. */
export const fontesTranscritas = () => handle().prepare(`
  SELECT DISTINCT s.id, s.path FROM sources s
  JOIN transcricao t ON t.source_id = s.id`).all();

/** Quantos arquivos têm alguma fala transcrita — o alcance real da busca. */
export const contarTranscritos = () =>
  handle().prepare('SELECT COUNT(DISTINCT source_id) n FROM transcricao').get().n;

export function buscarTranscricao(sourceId, consulta, limite = 500) {
  return handle().prepare(`
    SELECT t.id, t.track_id, t.t_in, t.t_out, t.texto
    FROM transcricao_fts f
    JOIN transcricao t ON t.id = f.rowid
    WHERE f.transcricao_fts MATCH ? AND t.source_id = ?
    ORDER BY t.t_in LIMIT ?`).all(consulta, sourceId, limite);
}

// ---------------------------------------------------------------- roteiros
//
// Um roteiro e um documento em blocos, ligado aos videos de onde ele sai.
// Os blocos vao como JSON: o roteiro e lido e gravado inteiro, e guardar
// bloco por bloco em linhas separadas so complicaria reordenar.

const fontesDoRoteiro = (id) => handle().prepare(`
  SELECT s.id, s.name, s.path, s.duration_s, s.fps, s.start_timecode
  FROM roteiro_fontes rf JOIN sources s ON s.id = rf.source_id
  WHERE rf.roteiro_id = ? ORDER BY rf.ord, s.name`).all(id);

export function listarRoteiros() {
  return handle().prepare(`
    SELECT r.id, r.titulo, r.criado_em, r.atualizado_em,
           (SELECT COUNT(*) FROM roteiro_fontes rf WHERE rf.roteiro_id = r.id) AS videos,
           json_array_length(r.blocos) AS blocos
    FROM roteiros r ORDER BY r.atualizado_em DESC`).all();
}

export function getRoteiro(id) {
  const r = handle().prepare('SELECT * FROM roteiros WHERE id=?').get(id);
  if (!r) return null;
  let blocos = [];
  try { blocos = JSON.parse(r.blocos); } catch { blocos = []; }
  return { ...r, blocos, fontes: fontesDoRoteiro(id) };
}

export function criarRoteiro({ titulo, fontes = [] } = {}) {
  const d = handle();
  const r = d.prepare('INSERT INTO roteiros (titulo) VALUES (?)')
    .run(String(titulo || 'Roteiro sem título').slice(0, 200));
  const id = rid(r);
  fontes.forEach((sid, i) => ligarFonteAoRoteiro(id, sid, i));
  return getRoteiro(id);
}

export function salvarRoteiro(id, { titulo, blocos }) {
  const atual = handle().prepare('SELECT id FROM roteiros WHERE id=?').get(id);
  if (!atual) return null;
  const sets = [];
  const args = [];
  if (titulo !== undefined) { sets.push('titulo=?'); args.push(String(titulo).slice(0, 200)); }
  if (blocos !== undefined) { sets.push('blocos=?'); args.push(JSON.stringify(blocos)); }
  sets.push("atualizado_em=datetime('now')");
  handle().prepare(`UPDATE roteiros SET ${sets.join(', ')} WHERE id=?`).run(...args, id);
  return getRoteiro(id);
}

export function ligarFonteAoRoteiro(roteiroId, sourceId, ord) {
  const n = ord ?? handle().prepare(
    'SELECT COUNT(*) n FROM roteiro_fontes WHERE roteiro_id=?').get(roteiroId).n;
  handle().prepare(`INSERT OR IGNORE INTO roteiro_fontes (roteiro_id, source_id, ord)
    VALUES (?,?,?)`).run(roteiroId, sourceId, n);
}

export function desligarFonteDoRoteiro(roteiroId, sourceId) {
  handle().prepare('DELETE FROM roteiro_fontes WHERE roteiro_id=? AND source_id=?')
    .run(roteiroId, sourceId);
}

export function apagarRoteiro(id) {
  handle().prepare('DELETE FROM roteiros WHERE id=?').run(id);
}

/** Os roteiros que usam este video — pra o player oferecer "abrir o roteiro". */
export const roteirosDaFonte = (sourceId) => handle().prepare(`
  SELECT r.id, r.titulo, r.atualizado_em FROM roteiros r
  JOIN roteiro_fontes rf ON rf.roteiro_id = r.id
  WHERE rf.source_id = ? ORDER BY r.atualizado_em DESC`).all(sourceId);
