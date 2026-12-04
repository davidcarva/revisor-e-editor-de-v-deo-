// O roteirista: onde o roteiro é escrito, com o material dos vídeos à mão.
//
// Um roteiro se liga a um ou mais vídeos. Enquanto você escreve, as marcações
// deles (já em árvore: problema → tentativas → solução) e as falas ficam na
// coluna da direita; um clique traz o trecho pro texto com o timecode junto.
// O roteiro não copia o vídeo nem prende as marcações: apagar o roteiro não
// apaga nada dos vídeos, e desligar um vídeo não apaga o que já foi escrito.
//
// Salva sozinho, um instante depois de você parar de digitar.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  api, PAPEIS, type Bloco, type Fala, type FonteDoRoteiro, type Marcador, type Midia,
  type ResumoRoteiro, type Roteiro,
} from '../lib/api';
import { baseDoArquivo, corDoMarcador, duracaoCurta, tcDaOrigem } from '../lib/tempo';
import { copiarRico, emArvore, escapar } from '../lib/roteiro';

type Props = {
  aberto: number | null;
  aoAbrirRoteiro: (id: number | null) => void;
  aoAbrirVideo: (caminho: string, inicio?: number) => void;
  aoAvisar: (msg: string) => void;
  /** Mostrar as marcações feitas pela transcrição — o mesmo interruptor do registro. */
  verDaFala: boolean;
};

const ROTULO: Record<string, string> = {
  ...Object.fromEntries(PAPEIS.map((p) => [p.papel, p.rotulo])),
  log: 'Nota', fala: 'Fala', corte: 'Corte',
};

const novoId = () => (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`);

/** Timecode de um instante no relógio do próprio vídeo. */
const tcDe = (f: FonteDoRoteiro | undefined, t: number) =>
  f ? tcDaOrigem(t, baseDoArquivo(f.fps, f.start_timecode), f.start_timecode).slice(0, 8)
    : duracaoCurta(t);

const nomeCurto = (nome: string) => nome.replace(/\.[^.]+$/, '');

export function Roteirista({ aberto, aoAbrirRoteiro, aoAbrirVideo, aoAvisar, verDaFala }: Props) {
  const [lista, setLista] = useState<ResumoRoteiro[]>([]);
  const [roteiro, setRoteiro] = useState<Roteiro | null>(null);
  const [titulo, setTitulo] = useState('');
  const [blocos, setBlocos] = useState<Bloco[]>([]);
  const [foco, setFoco] = useState<number | null>(null);
  const [estado, setEstado] = useState<'salvo' | 'salvando' | 'sujo' | 'erro'>('salvo');

  const carregarLista = useCallback(() => {
    api.roteiros().then(setLista).catch((e) => aoAvisar(String(e.message)));
  }, [aoAvisar]);
  useEffect(carregarLista, [carregarLista]);

  // Abrir um roteiro traz tudo de uma vez; os blocos ficam no estado local e o
  // servidor só recebe a versão final de cada rajada de digitação.
  useEffect(() => {
    if (aberto == null) { setRoteiro(null); return; }
    let vivo = true;
    api.roteiro(aberto).then((r) => {
      if (!vivo) return;
      setRoteiro(r);
      setTitulo(r.titulo);
      setBlocos(r.blocos);
      setFoco(null);
      setEstado('salvo');
    }).catch((e) => { aoAvisar(String(e.message)); aoAbrirRoteiro(null); });
    return () => { vivo = false; };
  }, [aberto, aoAvisar, aoAbrirRoteiro]);

  // --------------------------------------------------------- salvar sozinho
  const pendente = useRef<{ id: number; titulo: string; blocos: Bloco[] } | null>(null);

  const salvarJa = useCallback(async () => {
    const p = pendente.current;
    if (!p) return;
    pendente.current = null;
    setEstado('salvando');
    try {
      await api.salvarRoteiro(p.id, { titulo: p.titulo, blocos: p.blocos });
      setEstado((e) => (e === 'salvando' ? 'salvo' : e));
      setLista((l) => l.map((r) => (r.id === p.id
        ? { ...r, titulo: p.titulo, blocos: p.blocos.length, atualizado_em: new Date().toISOString() }
        : r)));
    } catch (e) {
      setEstado('erro');
      aoAvisar(`não salvou: ${(e as Error).message}`);
    }
  }, [aoAvisar]);

  const mudou = useCallback((t: string, b: Bloco[]) => {
    if (!roteiro) return;
    pendente.current = { id: roteiro.id, titulo: t, blocos: b };
    setEstado('sujo');
  }, [roteiro]);

  useEffect(() => {
    if (estado !== 'sujo') return;
    const id = window.setTimeout(salvarJa, 700);
    return () => clearTimeout(id);
  }, [estado, titulo, blocos, salvarJa]);

  // Trocar de roteiro, de aba ou abrir um vídeo não pode perder a última frase.
  useEffect(() => () => { salvarJa(); }, [aberto, salvarJa]);

  const trocarBlocos = (b: Bloco[]) => { setBlocos(b); mudou(titulo, b); };
  const trocarTitulo = (t: string) => { setTitulo(t); mudou(t, blocos); };

  /** Insere depois do bloco em foco — ou no fim, se nada está em foco. */
  const inserir = (novos: Bloco[]) => {
    const pos = foco != null && foco < blocos.length ? foco + 1 : blocos.length;
    const b = [...blocos.slice(0, pos), ...novos, ...blocos.slice(pos)];
    trocarBlocos(b);
    setFoco(pos + novos.length - 1);
  };

  const mexer = (i: number, patch: Partial<Bloco>) =>
    trocarBlocos(blocos.map((b, k) => (k === i ? { ...b, ...patch } : b)));
  const mover = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= blocos.length) return;
    const b = [...blocos];
    [b[i], b[j]] = [b[j], b[i]];
    trocarBlocos(b);
    setFoco(j);
  };
  const tirar = (i: number) => {
    trocarBlocos(blocos.filter((_, k) => k !== i));
    setFoco(null);
  };

  // ------------------------------------------------------------- roteiros
  const novo = async () => {
    try {
      const r = await api.criarRoteiro();
      carregarLista();
      aoAbrirRoteiro(r.id);
    } catch (e) { aoAvisar(String((e as Error).message)); }
  };

  const apagar = async (r: ResumoRoteiro) => {
    if (!window.confirm(`Apagar o roteiro "${r.titulo}"?\n\n`
      + 'O texto do roteiro some de vez. Os vídeos e as marcações deles ficam como estão.')) return;
    try {
      await api.apagarRoteiro(r.id);
      if (aberto === r.id) { pendente.current = null; aoAbrirRoteiro(null); }
      carregarLista();
    } catch (e) { aoAvisar(String((e as Error).message)); }
  };

  const fontes = roteiro?.fontes ?? [];
  const fontePorId = useMemo(() => new Map(fontes.map((f) => [f.id, f])), [fontes]);

  const copiar = async () => {
    const { html, texto } = exportarRoteiro(titulo, blocos, fontePorId);
    try {
      const modo = await copiarRico(html, texto);
      aoAvisar(modo === 'rico' ? 'roteiro copiado — cole no Google Docs' : 'roteiro copiado como texto puro');
    } catch (e) {
      // Sem foco na janela o clipboard recusa; calado, pareceria ter copiado.
      aoAvisar(`não consegui copiar: ${(e as Error).message}`);
    }
  };

  return (
    <div className="roteirista">
      <aside className="rot-lista">
        <header>
          <strong>Roteiros</strong>
          <button className="primario" onClick={novo}>+ Novo</button>
        </header>
        {lista.length === 0 && (
          <p className="vazio">
            Nenhum roteiro ainda. Crie um aqui, ou abra um vídeo e use o botão
            <b> Roteiro</b> — ele já nasce ligado àquele vídeo.
          </p>
        )}
        {lista.map((r) => (
          <div
            key={r.id}
            className={`rot-item ${r.id === aberto ? 'on' : ''}`}
            onClick={() => aoAbrirRoteiro(r.id)}
          >
            <span className="rot-item-titulo">{r.titulo}</span>
            <span className="rot-item-info">
              {r.videos} {r.videos === 1 ? 'vídeo' : 'vídeos'} · {r.blocos} {r.blocos === 1 ? 'bloco' : 'blocos'}
            </span>
            <button
              className="rot-item-apagar"
              onClick={(e) => { e.stopPropagation(); apagar(r); }}
              title="Apagar este roteiro"
            >✕</button>
          </div>
        ))}
      </aside>

      {!roteiro ? (
        <div className="rot-vazio">
          <h2>Roteirista</h2>
          <p>
            Um roteiro se liga a um ou mais vídeos. Enquanto você escreve, as
            marcações e as falas deles ficam ao lado — um clique traz o trecho
            com o timecode pro texto.
          </p>
          <button className="primario" onClick={novo}>Começar um roteiro</button>
        </div>
      ) : (
        <>
          <main className="rot-editor">
            <header className="rot-editor-topo">
              <input
                className="rot-titulo"
                value={titulo}
                onChange={(e) => trocarTitulo(e.target.value)}
                placeholder="Título do roteiro"
              />
              <span className={`rot-estado ${estado}`}>
                {estado === 'salvo' ? 'salvo' : estado === 'erro' ? 'não salvou' : 'salvando…'}
              </span>
              <button onClick={copiar} disabled={!blocos.length}
                title="Copia o roteiro formatado; cole no Google Docs">Copiar</button>
            </header>

            <div className="rot-blocos">
              {blocos.length === 0 && (
                <p className="vazio">
                  Escreva à vontade — ou monte o esqueleto a partir das marcações
                  de um vídeo, na coluna da direita, e preencha por cima.
                </p>
              )}
              {blocos.map((b, i) => (
                <BlocoUI
                  key={b.id}
                  bloco={b}
                  fonte={b.source_id != null ? fontePorId.get(b.source_id) : undefined}
                  emFoco={foco === i}
                  aoFocar={() => setFoco(i)}
                  aoMudar={(patch) => mexer(i, patch)}
                  aoMover={(d) => mover(i, d)}
                  aoTirar={() => tirar(i)}
                  aoAssistir={(f, t) => { salvarJa(); aoAbrirVideo(f.path, t); }}
                />
              ))}
              <div className="rot-inserir">
                <button onClick={() => inserir([{ id: novoId(), tipo: 'texto', texto: '' }])}>+ texto</button>
                <button onClick={() => inserir([{ id: novoId(), tipo: 'secao', texto: '' }])}>+ seção</button>
                {foco != null && (
                  <span className="dica">entra depois do bloco destacado · <button
                    className="link" onClick={() => setFoco(null)}>inserir no fim</button></span>
                )}
              </div>
            </div>
          </main>

          <Material
            roteiro={roteiro}
            verDaFala={verDaFala}
            aoMudarRoteiro={(r) => { setRoteiro(r); carregarLista(); }}
            aoInserir={inserir}
            aoAssistir={(f, t) => { salvarJa(); aoAbrirVideo(f.path, t); }}
            aoAvisar={aoAvisar}
          />
        </>
      )}
    </div>
  );
}

// -------------------------------------------------------------------- blocos

function TextoQueCresce({ valor, aoMudar, aoFocar, className, placeholder }: {
  valor: string; aoMudar: (v: string) => void; aoFocar: () => void;
  className: string; placeholder: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [valor]);
  return (
    <textarea
      ref={ref}
      rows={1}
      className={className}
      value={valor}
      placeholder={placeholder}
      onFocus={aoFocar}
      onChange={(e) => aoMudar(e.target.value)}
    />
  );
}

function BlocoUI({ bloco, fonte, emFoco, aoFocar, aoMudar, aoMover, aoTirar, aoAssistir }: {
  bloco: Bloco;
  fonte: FonteDoRoteiro | undefined;
  emFoco: boolean;
  aoFocar: () => void;
  aoMudar: (patch: Partial<Bloco>) => void;
  aoMover: (d: -1 | 1) => void;
  aoTirar: () => void;
  aoAssistir: (f: FonteDoRoteiro, t: number) => void;
}) {
  const acoes = (
    <div className="bloco-acoes">
      <button onClick={() => aoMover(-1)} title="Subir">↑</button>
      <button onClick={() => aoMover(1)} title="Descer">↓</button>
      <button onClick={aoTirar} title="Tirar do roteiro">✕</button>
    </div>
  );

  if (bloco.tipo === 'secao') {
    return (
      <div className={`bloco secao ${emFoco ? 'foco' : ''}`} onClick={aoFocar}>
        <input
          className="bloco-secao"
          value={bloco.texto}
          placeholder="Seção"
          onFocus={aoFocar}
          onChange={(e) => aoMudar({ texto: e.target.value })}
        />
        {acoes}
      </div>
    );
  }

  if (bloco.tipo === 'trecho') {
    const papel = bloco.papel ?? 'log';
    const cor = corDoPapel(papel);
    const temFim = bloco.t_out != null && bloco.t_out > (bloco.t_in ?? 0);
    return (
      <div
        className={`bloco trecho ${emFoco ? 'foco' : ''}`}
        style={{ borderLeftColor: cor }}
        onClick={aoFocar}
      >
        <div className="trecho-topo">
          <span className="trecho-papel" style={{ color: cor }}>{ROTULO[papel] ?? papel}</span>
          {fonte ? (
            <button
              className="trecho-tc"
              onClick={(e) => { e.stopPropagation(); aoAssistir(fonte, bloco.t_in ?? 0); }}
              title={`Abrir ${fonte.name} neste ponto`}
            >
              ▶ {tcDe(fonte, bloco.t_in ?? 0)}
              {temFim && <em> +{duracaoCurta((bloco.t_out as number) - (bloco.t_in as number), true)}</em>}
              <span className="trecho-video">{nomeCurto(fonte.name)}</span>
            </button>
          ) : (
            <span className="trecho-tc desligado" title="Este vídeo foi desligado do roteiro">
              {duracaoCurta(bloco.t_in ?? 0)} · vídeo desligado
            </span>
          )}
        </div>
        <TextoQueCresce
          className="trecho-texto"
          valor={bloco.texto}
          aoMudar={(texto) => aoMudar({ texto })}
          aoFocar={aoFocar}
          placeholder="o que acontece aqui"
        />
        {acoes}
      </div>
    );
  }

  return (
    <div className={`bloco texto ${emFoco ? 'foco' : ''}`} onClick={aoFocar}>
      <TextoQueCresce
        className="bloco-texto"
        valor={bloco.texto}
        aoMudar={(texto) => aoMudar({ texto })}
        aoFocar={aoFocar}
        placeholder="Escreva…"
      />
      {acoes}
    </div>
  );
}

const corDoPapel = (papel: string) => {
  const nome = { meta: 'azul', problema: 'vermelho', solucao: 'verde', tentativa: 'laranja',
    contexto: 'roxo', fala: 'ciano' }[papel];
  return nome ? corDoMarcador(nome) : 'var(--borda-forte)';
};

// ----------------------------------------------------------------- material

/**
 * A coluna da direita: os vídeos ligados e o que já se sabe deles.
 *
 * Marcações vêm em árvore — o problema com as tentativas e a solução embaixo —,
 * que é a forma do roteiro. As falas entram pela busca, porque três horas de
 * transcrição numa coluna seriam ruído; o que se procura nelas é uma frase.
 */
function Material({ roteiro, verDaFala, aoMudarRoteiro, aoInserir, aoAssistir, aoAvisar }: {
  roteiro: Roteiro;
  verDaFala: boolean;
  aoMudarRoteiro: (r: Roteiro) => void;
  aoInserir: (b: Bloco[]) => void;
  aoAssistir: (f: FonteDoRoteiro, t: number) => void;
  aoAvisar: (msg: string) => void;
}) {
  const [marcas, setMarcas] = useState<Record<number, Marcador[]>>({});
  const [aberto, setAberto] = useState<Record<number, boolean>>({});
  const [busca, setBusca] = useState('');
  const [achados, setAchados] = useState<{ fonte: FonteDoRoteiro; falas: Fala[] }[] | null>(null);
  const [ligando, setLigando] = useState(false);

  const fontes = roteiro.fontes;
  const chave = fontes.map((f) => f.id).join(',');

  useEffect(() => {
    let vivo = true;
    Promise.all(fontes.map((f) => api.marcadores(f.id).then((l) => [f.id, l] as const)
      .catch(() => [f.id, [] as Marcador[]] as const)))
      .then((pares) => { if (vivo) setMarcas(Object.fromEntries(pares)); });
    return () => { vivo = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chave]);

  // Busca nas falas de todos os vídeos ligados, com atraso pra não buscar a cada tecla.
  useEffect(() => {
    const q = busca.trim();
    if (!q) { setAchados(null); return; }
    let vivo = true;
    const id = window.setTimeout(async () => {
      const r = await Promise.all(fontes.map(async (f) => ({
        fonte: f,
        falas: await api.buscarNaTranscricao(f.id, q).then((x) => x.trechos).catch(() => [] as Fala[]),
      })));
      if (vivo) setAchados(r);
    }, 250);
    return () => { vivo = false; clearTimeout(id); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busca, chave]);

  const visiveis = (sid: number) => (marcas[sid] ?? [])
    .filter((m) => verDaFala || m.origem !== 'transcricao');

  const blocoDaMarca = (f: FonteDoRoteiro, m: Marcador): Bloco => ({
    id: novoId(), tipo: 'trecho', texto: m.text, source_id: f.id,
    t_in: m.t_in, t_out: m.t_out, papel: m.kind, marker_id: m.id,
  });

  /**
   * O esqueleto: uma seção com o nome do vídeo e, embaixo, cada marcação com
   * papel na ordem da árvore. Notas soltas ficam de fora — são lembretes seus,
   * não pedaços da história.
   */
  const esqueleto = (f: FonteDoRoteiro) => {
    const comPapel = visiveis(f.id).filter((m) => PAPEIS.some((p) => p.papel === m.kind));
    if (!comPapel.length) {
      aoAvisar('este vídeo ainda não tem marcações com papel (meta, problema, solução…)');
      return;
    }
    const b: Bloco[] = [{ id: novoId(), tipo: 'secao', texto: nomeCurto(f.name) }];
    for (const { m, filhos } of emArvore(comPapel)) {
      b.push(blocoDaMarca(f, m), ...filhos.map((x) => blocoDaMarca(f, x)));
    }
    aoInserir(b);
    aoAvisar(`${b.length - 1} trechos de ${nomeCurto(f.name)} no roteiro`);
  };

  const desligar = async (f: FonteDoRoteiro) => {
    try { aoMudarRoteiro(await api.desligarVideo(roteiro.id, f.id)); }
    catch (e) { aoAvisar(String((e as Error).message)); }
  };

  const ligar = async (m: Midia) => {
    setLigando(true);
    try {
      aoMudarRoteiro(await api.ligarVideo(roteiro.id, { caminho: m.caminho }));
      aoAvisar(`${m.nome} ligado ao roteiro`);
    } catch (e) { aoAvisar(String((e as Error).message)); }
    finally { setLigando(false); }
  };

  return (
    <aside className="rot-material">
      <header>
        <strong>Material</strong>
        <span className="contagem">{fontes.length} {fontes.length === 1 ? 'vídeo' : 'vídeos'}</span>
      </header>

      <AdicionarVideo ocupado={ligando} jaLigados={fontes} aoEscolher={ligar} />

      {fontes.length > 0 && (
        <input
          className="busca rot-busca-fala"
          placeholder="buscar nas falas destes vídeos…"
          value={busca}
          onChange={(e) => setBusca(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') setBusca(''); }}
        />
      )}

      <div className="rot-material-corpo">
        {achados && (
          <section className="rot-achados">
            {achados.every((a) => !a.falas.length) && (
              <p className="vazio">Nenhuma fala com “{busca.trim()}” nesses vídeos — ou eles ainda não foram transcritos.</p>
            )}
            {achados.filter((a) => a.falas.length).map(({ fonte: f, falas }) => (
              <div key={f.id} className="rot-grupo">
                <div className="rot-grupo-nome">{nomeCurto(f.name)} <small>{falas.length}</small></div>
                {falas.slice(0, 60).map((x) => (
                  <div key={x.id} className="rot-linha">
                    <button className="rot-tc" onClick={() => aoAssistir(f, x.t_in)} title="Assistir daqui">
                      {tcDe(f, x.t_in)}
                    </button>
                    <span className="rot-linha-texto">{x.texto}</span>
                    <button
                      className="rot-mais"
                      onClick={() => aoInserir([{
                        id: novoId(), tipo: 'trecho', texto: x.texto, source_id: f.id,
                        t_in: x.t_in, t_out: x.t_out, papel: 'fala',
                      }])}
                      title="Trazer esta fala pro roteiro"
                    >+</button>
                  </div>
                ))}
              </div>
            ))}
          </section>
        )}

        {!achados && fontes.length === 0 && (
          <p className="vazio">
            Ligue os vídeos de que este roteiro fala. As marcações deles aparecem
            aqui, prontas pra entrar no texto.
          </p>
        )}

        {!achados && fontes.map((f) => {
          const lista = visiveis(f.id);
          const fechado = aberto[f.id] === false;
          const arvore = emArvore(lista);
          return (
            <section key={f.id} className="rot-video">
              <div className="rot-video-topo">
                <button
                  className="rot-video-nome"
                  onClick={() => setAberto((a) => ({ ...a, [f.id]: fechado }))}
                  title={f.path}
                >
                  <span className="seta">{fechado ? '▸' : '▾'}</span>
                  {nomeCurto(f.name)}
                  <small>{duracaoCurta(f.duration_s)} · {lista.length} marcações</small>
                </button>
                <button onClick={() => aoAssistir(f, 0)} title="Abrir o vídeo">▶</button>
                <button onClick={() => desligar(f)} title="Desligar do roteiro — o que já foi escrito fica">✕</button>
              </div>
              {!fechado && (
                <>
                  {lista.length > 0 && (
                    <button className="rot-esqueleto" onClick={() => esqueleto(f)}
                      title="Traz as marcações com papel, na ordem problema → tentativa → solução">
                      Montar esqueleto com as marcações
                    </button>
                  )}
                  {lista.length === 0 && (
                    <p className="vazio pequeno">
                      Sem marcações ainda. Abra o vídeo e marque com G P S X C, ou
                      selecione trechos na transcrição.
                    </p>
                  )}
                  {arvore.map(({ m, filhos }) => (
                    <div key={m.id}>
                      <LinhaMarca f={f} m={m} filho={false}
                        aoInserir={() => aoInserir([blocoDaMarca(f, m)])} aoAssistir={aoAssistir} />
                      {filhos.map((x) => (
                        <LinhaMarca key={x.id} f={f} m={x} filho
                          aoInserir={() => aoInserir([blocoDaMarca(f, x)])} aoAssistir={aoAssistir} />
                      ))}
                    </div>
                  ))}
                </>
              )}
            </section>
          );
        })}
      </div>
    </aside>
  );
}

function LinhaMarca({ f, m, filho, aoInserir, aoAssistir }: {
  f: FonteDoRoteiro; m: Marcador; filho: boolean;
  aoInserir: () => void; aoAssistir: (f: FonteDoRoteiro, t: number) => void;
}) {
  const cor = corDoPapel(m.kind);
  return (
    <div className={`rot-linha ${filho ? 'filho' : ''}`} style={{ borderLeftColor: cor }}>
      <button className="rot-tc" onClick={() => aoAssistir(f, m.t_in)} title="Assistir daqui">
        {tcDe(f, m.t_in)}
      </button>
      <span className="rot-linha-texto">
        {m.kind !== 'log' && <b style={{ color: cor }}>{ROTULO[m.kind] ?? m.kind} </b>}
        {m.text || <i className="sem-frase">sem frase</i>}
        {m.origem === 'transcricao' && <span className="item-origem">da fala</span>}
      </span>
      <button className="rot-mais" onClick={aoInserir} title="Trazer pro roteiro">+</button>
    </div>
  );
}

/** Procura um vídeo na biblioteca pelo nome e liga ao roteiro. */
function AdicionarVideo({ ocupado, jaLigados, aoEscolher }: {
  ocupado: boolean; jaLigados: FonteDoRoteiro[]; aoEscolher: (m: Midia) => void;
}) {
  const [q, setQ] = useState('');
  const [itens, setItens] = useState<Midia[]>([]);

  useEffect(() => {
    const t = q.trim();
    if (!t) { setItens([]); return; }
    let vivo = true;
    const id = window.setTimeout(() => {
      api.biblioteca({ q: t, tipo: 'video', limite: 8 })
        .then((r) => { if (vivo) setItens(r.itens); })
        .catch(() => undefined);
    }, 200);
    return () => { vivo = false; clearTimeout(id); };
  }, [q]);

  const ligados = new Set(jaLigados.map((f) => f.path.toLowerCase()));

  return (
    <div className="rot-adicionar">
      <input
        className="busca"
        placeholder="+ ligar um vídeo (procure pelo nome)"
        value={q}
        disabled={ocupado}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') setQ(''); }}
      />
      {itens.length > 0 && (
        <div className="rot-sugestoes">
          {itens.map((m) => {
            const ja = ligados.has(m.caminho.toLowerCase());
            return (
              <button
                key={m.id}
                disabled={ja || ocupado}
                onClick={() => { aoEscolher(m); setQ(''); }}
                title={m.caminho}
              >
                <span>{nomeCurto(m.nome)}</span>
                <small>{ja ? 'já ligado' : m.pasta.split(/[\\/]/).slice(-2).join('/')}</small>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------- exportar

/** O roteiro em HTML (pro Docs) e em texto puro, com os timecodes de cada trecho. */
function exportarRoteiro(titulo: string, blocos: Bloco[], fontes: Map<number, FonteDoRoteiro>) {
  const html: string[] = [`<h1 style="margin:0 0 12px 0">${escapar(titulo)}</h1>`];
  const texto: string[] = [titulo, ''];
  for (const b of blocos) {
    if (b.tipo === 'secao') {
      if (!b.texto.trim()) continue;
      html.push(`<h2 style="margin:18px 0 6px 0">${escapar(b.texto)}</h2>`);
      texto.push('', b.texto.toUpperCase(), '');
    } else if (b.tipo === 'texto') {
      if (!b.texto.trim()) continue;
      html.push(`<p style="margin:0 0 10px 0">${escapar(b.texto).replace(/\n/g, '<br>')}</p>`);
      texto.push(b.texto, '');
    } else {
      const f = b.source_id != null ? fontes.get(b.source_id) : undefined;
      const papel = ROTULO[b.papel ?? 'log'] ?? b.papel;
      const de = tcDe(f, b.t_in ?? 0);
      const ate = b.t_out != null && b.t_out > (b.t_in ?? 0) ? ` → ${tcDe(f, b.t_out)}` : '';
      const onde = `${f ? nomeCurto(f.name) : 'vídeo desligado'} · ${de}${ate}`;
      const cor = corDoPapel(b.papel ?? 'log').startsWith('var(') ? '#888' : corDoPapel(b.papel ?? 'log');
      html.push(`<p style="margin:0 0 10px 0;padding-left:10px;border-left:3px solid ${cor}">`
        + `<b style="color:${cor}">${escapar(papel)}</b> `
        + `<span style="color:#777">${escapar(onde)}</span>`
        + (b.texto.trim() ? `<br>${escapar(b.texto).replace(/\n/g, '<br>')}` : '')
        + '</p>');
      texto.push(`[${papel.toUpperCase()}] ${onde}`, ...(b.texto.trim() ? [`    ${b.texto}`] : []), '');
    }
  }
  return { html: html.join('\n'), texto: texto.join('\n').replace(/\n{3,}/g, '\n\n').trim() };
}
