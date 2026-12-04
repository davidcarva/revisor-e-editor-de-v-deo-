// Página inicial: a biblioteca de mídia do computador, navegável por pasta.
//
// A miniatura de cada vídeo é gerada no servidor na primeira vez que o cartão
// aparece na tela — nunca antes. Numa pasta com centenas de gravações, gerar
// tudo de uma vez seriam minutos de ffmpeg pra mostrar quatro fileiras.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ouvirProgresso, type Midia, type Pasta, type Subpasta } from '../lib/api';
import { duracaoCurta } from '../lib/tempo';
import { noElectron } from '../lib/sessao';
import { AnimatePresence, motion } from 'motion/react';
import { BarraSelecao, DialogoApagar } from './Organizar';
import { useLaco } from '../lib/laco';
import { lembrar, navegacao } from '../lib/navegacao';
import { useCapa } from '../lib/capas';
import { DialogoPreparar, FaixaFila } from './Preparo';
import { PainelEspaco } from './Espaco';
import { Vitrine } from './Vitrine';
import { BuscaNasFalas } from './BuscaNasFalas';
import { Detalhes, Icones, LadoALado, VISOES, type Visual } from './Visoes';

const tamanhoCurto = (n: number) =>
  (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);

const ultimoTrecho = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

const AGRUPAR: [string, string][] = [
  ['nenhum', 'Sem agrupar'],
  ['veredito', 'Por veredito'],
  ['dia', 'Por dia'],
  ['tipo', 'Vídeo / áudio'],
  ['ext', 'Por formato'],
];

// Agrupado por veredito, a ordem é a da decisão, não a do alfabeto: o que você
// aprovou primeiro, o que ainda não olhou por último.
const ORDEM_VEREDITO = ['Usar', 'Talvez', 'Descartar', 'Ainda não julguei'];

/**
 * Rótulo do grupo a que um arquivo pertence.
 *
 * Datas viram "Hoje"/"Ontem" quando estão perto, e data por extenso quando
 * estão longe — é assim que se pensa sobre as próprias gravações, não em
 * carimbos de tempo.
 */
const ROTULO_VEREDITO: Record<string, string> = {
  usar: 'Usar', talvez: 'Talvez', descartar: 'Descartar',
};

function grupoDe(m: Midia, modo: string): string {
  if (modo === 'veredito') return ROTULO_VEREDITO[m.veredito ?? ''] ?? 'Ainda não julguei';
  if (modo === 'tipo') return m.tipo === 'audio' ? 'Áudio' : 'Vídeo';
  if (modo === 'ext') return m.ext.replace('.', '').toUpperCase();
  const d = new Date(m.modificado);
  const dia = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((dia(new Date()) - dia(d)) / 86400000);
  if (diff <= 0) return 'Hoje';
  if (diff === 1) return 'Ontem';
  if (diff < 7) return `${diff} dias atrás`;
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' });
}

type Props = {
  aoAbrir: (caminho: string, inicio?: number) => void;
  aoAvisar: (msg: string) => void;
};

export function Inicio({ aoAbrir, aoAvisar }: Props) {
  const [itens, setItens] = useState<Midia[]>([]);
  const [recentes, setRecentes] = useState<Midia[]>([]);
  const [subpastas, setSubpastas] = useState<Subpasta[]>([]);
  const [diretos, setDiretos] = useState(0);
  const [raizes, setRaizes] = useState<Pasta[]>([]);
  const [contagem, setContagem] = useState({ total: 0, vistos: 0, semPoster: 0 });
  const [busca, setBusca] = useState(navegacao().busca);
  const [pasta, setPasta] = useState(navegacao().pasta);
  const [recursivo, setRecursivo] = useState(navegacao().recursivo);
  const [ordem, setOrdem] = useState(navegacao().ordem);
  const [dir, setDir] = useState<'asc' | 'desc'>(navegacao().dir);
  const [visual, setVisual] = useState<Visual>(() => {
    try { return (localStorage.getItem('revisor:visual') as Visual) || 'grade'; }
    catch { return 'grade'; }
  });
  const [ocupado, setOcupado] = useState(false);
  // Três eixos, não um. Ver o comentário em `listarMidia`, no servidor.
  const [tipo, setTipo] = useState(navegacao().tipo);
  const [veredito, setVeredito] = useState(navegacao().veredito);
  const [marca, setMarca] = useState(navegacao().marca);
  const [selecao, setSelecao] = useState<Set<number>>(new Set());
  const [preparando, setPreparando] = useState<string[] | null>(null);
  const [verEspaco, setVerEspaco] = useState(false);
  const [apagando, setApagando] = useState<number[] | null>(null);
  // Quantas mudanças o vigia viu desde a última releitura — só pra avisar.
  const [doDisco, setDoDisco] = useState(0);
  const [marcas, setMarcas] = useState(0);
  const [agrupar, setAgrupar] = useState(navegacao().agrupar);
  const [formatos, setFormatos] = useState<{ ext: string; tipo: string; n: number }[]>([]);
  const [vereditos, setVereditos] = useState<Record<string, number>>({});
  const ultimoClique = useRef<number | null>(null);
  // O que a lista na tela REALMENTE representa, preenchido quando a resposta
  // chega. O cabeçalho lê daqui, não dos filtros atuais: senão, no intervalo
  // entre clicar numa pasta e a resposta voltar, o título anuncia uma pasta
  // enquanto a grade ainda mostra o conteúdo da anterior.
  const [carregado, setCarregado] = useState({ pasta: '', busca: '', recursivo: false });
  const [carregando, setCarregando] = useState(false);
  const pedido = useRef(0);

  const carregar = useCallback(async () => {
    // Clicar rápido entre pastas dispara buscas que podem voltar fora de ordem.
    // Só a última pedida tem direito de escrever na tela.
    const meu = ++pedido.current;
    setCarregando(true);
    try {
      // Sem pasta e sem busca, a grade NAO lista nada.
      //
      // Listar o acervo inteiro — 384 arquivos, cada cartao com seu observador
      // e seu pedido de miniatura — custava memoria e segundos pra mostrar algo
      // que nao ajuda: ninguem procura um video rolando por 384. Quem procura,
      // busca; quem sabe onde esta, entra na pasta. O resto e a vitrine.
      const listando = Boolean(pasta || busca);
      const r = await api.biblioteca({
        q: busca, pasta, ordem, dir, tipo, veredito, marca,
        limite: listando ? 300 : 0,
        recursivo: pasta ? recursivo : true,
      });
      if (meu !== pedido.current) return;

      // A fileira de recentes só aparece na raiz e sem busca: em qualquer outro
      // lugar ela repetiria cartões que já estão logo abaixo.
      const novosRecentes = (!busca && !pasta)
        ? (await api.biblioteca({ ordem: 'vistos', limite: 12 })).itens
        : [];
      if (meu !== pedido.current) return;

      // Tudo junto, num só passo: lista, cabeçalho e recentes nunca aparecem
      // descrevendo coisas diferentes.
      setItens(listando ? r.itens : []);
      setSubpastas(r.subpastas ?? []);
      setDiretos(r.diretos ?? 0);
      setRaizes(r.pastas);
      setContagem(r.contagem);
      setFormatos(r.formatos ?? []);
      setVereditos(r.vereditos ?? {});
      setRecentes(novosRecentes);
      setCarregado({ pasta, busca, recursivo: pasta ? recursivo : true });
    } catch (e) {
      if (meu === pedido.current) aoAvisar(String((e as Error).message));
    } finally {
      if (meu === pedido.current) setCarregando(false);
    }
  }, [busca, pasta, ordem, dir, tipo, veredito, marca, recursivo, aoAvisar]);

  useEffect(() => {
    const id = window.setTimeout(carregar, busca ? 250 : 0);
    return () => clearTimeout(id);
  }, [carregar, busca]);

  // O vigia do servidor avisa quando um arquivo nasce ou some nas pastas
  // acompanhadas. Recarregar na hora é o ponto: a grade acompanha o Explorador
  // sem ninguém mandar atualizar.
  useEffect(() => ouvirProgresso((ev) => {
    if (ev.tipo !== 'biblioteca') return;
    setDoDisco((n) => n + (ev.novos ?? 0) + (ev.sumiram ?? 0));
    carregar();
  }), [carregar]);

  // O aviso de "mudou no disco" é um pisca, não um estado: some sozinho.
  useEffect(() => {
    if (!doDisco) return;
    const id = window.setTimeout(() => setDoDisco(0), 4000);
    return () => clearTimeout(id);
  }, [doDisco]);

  // Laço: arrastar no vazio desenha a caixa e seleciona o que ela cobrir.
  const trocarSelecao = useCallback((ids: number[], somar: boolean) => {
    setSelecao((atual) => {
      if (!somar) return new Set(ids);
      const nova = new Set(atual);
      for (const id of ids) nova.add(id);
      return nova;
    });
  }, []);
  const { area, caixa } = useLaco({
    seletor: '[data-id]',
    aoSelecionar: trocarSelecao,
    aoLimpar: () => setSelecao(new Set()),
  });

  const adicionarPasta = async () => {
    const escolhido = await window.revisor?.escolherPasta?.();
    const caminho = escolhido ?? window.prompt('Caminho da pasta:') ?? '';
    if (!caminho.trim()) return;
    setOcupado(true);
    try {
      const r = await api.adicionarPasta(caminho.trim());
      aoAvisar(`${r.achados} arquivos encontrados em ${r.pasta}`);
      await carregar();
    } catch (e) { aoAvisar(String((e as Error).message)); }
    finally { setOcupado(false); }
  };

  const revarrer = async () => {
    setOcupado(true);
    try {
      const r = await api.revarrer();
      aoAvisar(`${r.total} arquivos no catálogo`);
      await carregar();
    } catch (e) { aoAvisar(String((e as Error).message)); }
    finally { setOcupado(false); }
  };

  // Trilha de navegação: a raiz registrada, e depois cada nível abaixo dela.
  const trilha = useMemo(() => {
    if (!pasta) return [];
    const raiz = raizes.find((r) => pasta.startsWith(r.caminho));
    if (!raiz) return [{ nome: ultimoTrecho(pasta), caminho: pasta }];
    const passos = [{ nome: ultimoTrecho(raiz.caminho), caminho: raiz.caminho }];
    const resto = pasta.slice(raiz.caminho.length).replace(/^[\\/]+/, '');
    let acumulado = raiz.caminho.replace(/[\\/]+$/, '');
    for (const parte of resto.split(/[\\/]/).filter(Boolean)) {
      acumulado += `\\${parte}`;
      passos.push({ nome: parte, caminho: acumulado });
    }
    return passos;
  }, [pasta, raizes]);

  // Shift+clique seleciona o intervalo entre o último clique e este, na ordem
  // em que os cartões estão na tela.
  const selecionar = (id: number, e: React.MouseEvent) => {
    setSelecao((atual) => {
      const nova = new Set(atual);
      if (e.shiftKey && ultimoClique.current != null) {
        const ordemVisivel = itens.map((m) => m.id);
        const a = ordemVisivel.indexOf(ultimoClique.current);
        const b = ordemVisivel.indexOf(id);
        if (a >= 0 && b >= 0) {
          for (let i = Math.min(a, b); i <= Math.max(a, b); i++) nova.add(ordemVisivel[i]);
          return nova;
        }
      }
      if (nova.has(id)) nova.delete(id); else nova.add(id);
      return nova;
    });
    ultimoClique.current = id;
  };

  const marcarUm = async (id: number, campo: 'favorito' | 'revisado' | 'destaque', valor: boolean) => {
    try {
      await api.marcar(id, campo, valor);
      // A vitrine tem a própria consulta: sem este contador ela não ficaria
      // sabendo que a estrela de um cartão lá embaixo mudou.
      if (campo === 'destaque') setMarcas((n) => n + 1);
      await carregar();
    } catch (err) { aoAvisar(String((err as Error).message)); }
  };

  // Guarda onde você está, pra voltar de um vídeo cair aqui e não no começo.
  useEffect(() => {
    lembrar({ pasta, busca, ordem, dir, tipo, veredito, marca, recursivo, agrupar });
  }, [pasta, busca, ordem, dir, tipo, veredito, marca, recursivo, agrupar]);

  /**
   * Abre um vídeo levando junto a fila do que estava na tela.
   *
   * A fila é capturada AQUI, no clique, e não num efeito que acompanha a lista.
   * Entre fechar a biblioteca e o vídeo aparecer existe um instante em que o
   * App não tem nem `abrindo` nem `fonte` — e nesse instante a biblioteca
   * remonta vazia por um quadro. Um efeito contínuo gravaria essa lista vazia
   * por cima da boa, e o player abriria sem fila nenhuma.
   */
  const abrirComFila = useCallback((caminho: string) => {
    const visiveis = itens.length ? itens : recentes;
    const fila = visiveis.filter((m) => m.tipo === 'video').map((m) => m.caminho);
    lembrar({ fila: fila.includes(caminho) ? fila : [caminho] });
    aoAbrir(caminho);
  }, [itens, recentes, aoAbrir]);

  // A rolagem é guardada à parte: ela muda o tempo todo e não pode disparar
  // renderização. Restaurar espera a grade existir — antes disso não há altura
  // pra rolar até.
  //
  // Quem rola é `.inicio`, não a janela: o app ocupa a tela inteira e cada
  // painel rola por dentro. `window.scrollY` aqui é sempre zero.
  //
  // E restaura UMA vez só, na volta. Trocar de pasta, buscar ou o vigia
  // recarregar a lista também passam por aqui — puxar a rolagem de volta
  // nessas horas seria o app brigando com a mão de quem está usando.
  const jaRestaurou = useRef(false);
  useEffect(() => {
    const caixa = area.current;
    if (!caixa) return;
    const alvo = navegacao().rolagem;
    if (!jaRestaurou.current && alvo > 0 && !carregando) {
      jaRestaurou.current = true;
      requestAnimationFrame(() => { caixa.scrollTop = alvo; });
    }
    const aoRolar = () => lembrar({ rolagem: caixa.scrollTop });
    caixa.addEventListener('scroll', aoRolar, { passive: true });
    return () => caixa.removeEventListener('scroll', aoRolar);
  }, [carregando, area]);

  // Trocar de pasta ou buscar é começar de novo: a rolagem guardada era de
  // outra lista. Na PRIMEIRA execução, não — é justamente a volta de um vídeo,
  // e zerar aqui apagaria o valor antes do efeito de cima conseguir usá-lo.
  const primeiraNavegacao = useRef(true);
  useEffect(() => {
    if (primeiraNavegacao.current) { primeiraNavegacao.current = false; return; }
    jaRestaurou.current = true;
    lembrar({ rolagem: 0 });
  }, [pasta, busca]);

  // Esc limpa a seleção: é a saída óbvia quando se entra nela sem querer.
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelecao(new Set()); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, []);

  // Agrupar no cliente: a lista já está em mãos e tem no máximo 300 itens.
  // Pedir ao banco de novo só pra mudar o cabeçalho seria trabalho à toa.
  const grupos = useMemo(() => {
    if (agrupar === 'nenhum') return [{ titulo: '', itens }];
    const mapa = new Map<string, Midia[]>();
    for (const m of itens) {
      const g = grupoDe(m, agrupar);
      if (!mapa.has(g)) mapa.set(g, []);
      mapa.get(g)!.push(m);
    }
    const grupos = [...mapa.entries()].map(([titulo, lista]) => ({ titulo, itens: lista }));
    if (agrupar === 'veredito') {
      grupos.sort((a, b) => ORDEM_VEREDITO.indexOf(a.titulo) - ORDEM_VEREDITO.indexOf(b.titulo));
    }
    return grupos;
  }, [itens, agrupar]);

  // Clicar na coluna que já ordena inverte; clicar em outra começa pelo sentido
  // natural dela — texto sobe de A a Z, número e data descem do maior.
  const ordenarPor = (coluna: string) => {
    if (coluna === ordem) setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else { setOrdem(coluna); setDir(['nome', 'ext', 'pasta'].includes(coluna) ? 'asc' : 'desc'); }
  };

  const trocarVisual = (v: Visual) => {
    setVisual(v);
    try { localStorage.setItem('revisor:visual', v); } catch { /* modo privado */ }
  };

  const semNada = raizes.length === 0;

  return (
    <div className={`inicio ${carregando ? 'carregando' : ''}`} ref={area}>
      {carregando && <div className="barra-carregando"><i /></div>}
      <AnimatePresence>
        {caixa && caixa.w > 2 && caixa.h > 2 && (
          <motion.div
            className="laco"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
            style={{ left: caixa.x, top: caixa.y, width: caixa.w, height: caixa.h }}
          />
        )}
      </AnimatePresence>
      <AnimatePresence>
        {doDisco > 0 && (
          <motion.div
            className="aviso-disco"
            initial={{ opacity: 0, y: -10, filter: 'blur(4px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: -10, filter: 'blur(4px)' }}
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
          >
            <span className="disco-ponto" />
            {doDisco} mudança{doDisco > 1 ? 's' : ''} no disco
          </motion.div>
        )}
      </AnimatePresence>
      <header className="inicio-topo">
        <h1>Início</h1>
        <input
          className="inicio-busca"
          placeholder="buscar na biblioteca…"
          value={busca}
          onChange={(e) => setBusca(e.target.value)}
        />
        <div className="inicio-acoes">
          <button onClick={revarrer} disabled={ocupado || semNada} title="Reler as pastas">
            Atualizar
          </button>
          <button onClick={adicionarPasta} disabled={ocupado}>Adicionar pasta…</button>
          <button onClick={() => setVerEspaco(true)} title="Ver e liberar o espaço que o app ocupa">
            Espaço…
          </button>
          {noElectron() && (
            <button
              className="primario"
              onClick={async () => {
                const p = await window.revisor?.escolherArquivo();
                if (p) aoAbrir(p);
              }}
            >Abrir arquivo(s)</button>
          )}
        </div>
      </header>

      {!semNada && (
        <div className="inicio-barra">
          <nav className="trilha">
            <button className={pasta ? '' : 'on'} onClick={() => { setPasta(''); setBusca(''); }}>
              Início <small>({contagem.total} no acervo)</small>
            </button>
            {!pasta && raizes.map((r) => (
              <span key={r.caminho} className="trilha-raiz">
                <button onClick={() => setPasta(r.caminho)} title={r.caminho}>
                  {ultimoTrecho(r.caminho)}
                </button>
                <button
                  className="trilha-x"
                  title="Tirar da biblioteca (não apaga nada do disco)"
                  onClick={async (e) => {
                    e.stopPropagation();
                    await api.removerPasta(r.caminho);
                    carregar();
                  }}
                >✕</button>
              </span>
            ))}
            {trilha.map((p, i) => (
              <span key={p.caminho} className="trilha-passo">
                <span className="trilha-sep">›</span>
                <button
                  className={i === trilha.length - 1 ? 'on' : ''}
                  onClick={() => setPasta(p.caminho)}
                  title={p.caminho}
                >{p.nome}</button>
              </span>
            ))}
          </nav>

          <div className="inicio-controles">
            {pasta && subpastas.length > 0 && (
              <label className="alternador" title="Mostrar também o que está nas subpastas">
                <input
                  type="checkbox"
                  checked={recursivo}
                  onChange={(e) => setRecursivo(e.target.checked)}
                />
                incluir subpastas
              </label>
            )}
            <select value={tipo} onChange={(e) => setTipo(e.target.value)} title="Tipo de arquivo">
              <option value="">Todos os tipos</option>
              <option value="video">Só vídeo</option>
              <option value="audio">Só áudio</option>
              {formatos.map((f) => (
                <option key={f.ext} value={f.ext}>{f.ext} ({f.n})</option>
              ))}
            </select>
            <select
              className={veredito ? 'ligado' : ''}
              value={veredito}
              onChange={(e) => setVeredito(e.target.value)}
              title="Triagem"
            >
              <option value="">Qualquer veredito</option>
              <option value="semVeredito">
                Ainda não julguei{vereditos.semVeredito ? ` (${vereditos.semVeredito})` : ''}
              </option>
              <option value="usar">Usar{vereditos.usar ? ` (${vereditos.usar})` : ''}</option>
              <option value="talvez">Talvez{vereditos.talvez ? ` (${vereditos.talvez})` : ''}</option>
              <option value="descartar">
                Descartar{vereditos.descartar ? ` (${vereditos.descartar})` : ''}
              </option>
            </select>
            <select
              className={marca ? 'ligado' : ''}
              value={marca}
              onChange={(e) => setMarca(e.target.value)}
              title="Marcas"
            >
              <option value="">Qualquer marca</option>
              <option value="destaques">★ Na vitrine</option>
              <option value="favoritos">Favoritos</option>
              <option value="naoRevisados">Ainda não revisados</option>
              <option value="revisados">Já revisados</option>
            </select>
            <select value={agrupar} onChange={(e) => setAgrupar(e.target.value)} title="Agrupar">
              {AGRUPAR.map(([v, r]) => <option key={v} value={v}>{r}</option>)}
            </select>
            <select
              value={`${ordem}:${dir}`}
              onChange={(e) => {
                const [c, d2] = e.target.value.split(':');
                setOrdem(c); setDir(d2 as 'asc' | 'desc');
              }}
              title="Ordenar por"
            >
              <option value="modificado:desc">Mais recentes</option>
              <option value="modificado:asc">Mais antigos</option>
              <option value="nome:asc">Nome A–Z</option>
              <option value="nome:desc">Nome Z–A</option>
              <option value="duracao:desc">Mais longos</option>
              <option value="tamanho:desc">Maiores</option>
            </select>
            <div className="visoes" role="group" aria-label="Modo de visualização">
              {VISOES.map((v) => (
                <button
                  key={v.id}
                  className={visual === v.id ? 'on' : ''}
                  onClick={() => trocarVisual(v.id)}
                  title={v.rotulo}
                  aria-pressed={visual === v.id}
                >{v.icone}</button>
              ))}
            </div>
          </div>
        </div>
      )}

      {semNada && (
        <div className="inicio-vazio">
          <p>Nenhuma pasta na biblioteca ainda.</p>
          <p className="detalhe">
            Aponte as pastas onde você guarda gravação e material bruto. O Revisor
            só lê o que existe lá — não move, não renomeia e não apaga nada.
          </p>
          <button className="primario" onClick={adicionarPasta} disabled={ocupado}>
            Adicionar pasta…
          </button>
        </div>
      )}

      {selecao.size > 0 && (
        <BarraSelecao
          ids={[...selecao]}
          pastaAtual={pasta}
          subpastas={subpastas}
          aoAvisar={aoAvisar}
          aoLimpar={() => setSelecao(new Set())}
          aoPreparar={() => setPreparando(
            itens.filter((m) => selecao.has(m.id)).map((m) => m.caminho),
          )}
          aoApagar={() => setApagando([...selecao])}
          aoTerminar={async (msg) => { aoAvisar(msg); setSelecao(new Set()); await carregar(); }}
        />
      )}

      {apagando && (
        <DialogoApagar
          ids={apagando}
          nomes={itens.filter((m) => apagando.includes(m.id)).map((m) => m.nome)}
          aoAvisar={aoAvisar}
          aoFechar={() => setApagando(null)}
          aoTerminar={async (msg, foram) => {
            aoAvisar(msg);
            setApagando(null);
            // Tira da tela ANTES de recarregar: é isso que dá a animação de
            // saída. Esperar a resposta do servidor faria o cartão sumir seco.
            setItens((l) => l.filter((m) => !foram.includes(m.id)));
            setSelecao(new Set());
            await carregar();
          }}
        />
      )}

      {preparando && (
        <DialogoPreparar
          caminhos={preparando}
          aoAvisar={aoAvisar}
          aoFechar={() => { setPreparando(null); setSelecao(new Set()); }}
        />
      )}
      {verEspaco && (
        <PainelEspaco aoAvisar={aoAvisar} aoFechar={() => setVerEspaco(false)} />
      )}
      <FaixaFila aoAvisar={aoAvisar} />

      {!semNada && (
        <Vitrine
          versao={marcas}
          contagem={{ total: contagem.total, vistos: contagem.vistos }}
          aoAbrir={aoAbrir}
          aoPreparar={(caminhos) => setPreparando(caminhos)}
          aoAvisar={aoAvisar}
        />
      )}

      {subpastas.length > 0 && !busca && (
        <section>
          <h2>Pastas <small>{subpastas.length}</small></h2>
          <div className="grade-pastas">
            {subpastas.map((s) => (
              <button key={s.caminho} className="cartao-pasta" onClick={() => setPasta(s.caminho)}>
                <span className="cartao-pasta-icone">📁</span>
                <span className="cartao-pasta-nome" title={s.caminho}>{s.nome}</span>
                <span className="cartao-pasta-n">{s.arquivos}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {recentes.length > 0 && (
        <section>
          <h2>Mídia recente</h2>
          <Grade
            itens={recentes}
            aoAbrir={abrirComFila}
            selecao={selecao}
            aoSelecionar={selecionar}
            aoMarcar={marcarUm}
            visual={visual === 'detalhes' ? 'grade' : visual}
          />
        </section>
      )}

      {busca.trim() && (
        <BuscaNasFalas
          busca={busca}
          aoAbrir={(caminho, inicio) => {
            // Uma fala achada não vem de lista nenhuma: a fila é só ela.
            lembrar({ fila: [caminho] });
            aoAbrir(caminho, inicio);
          }}
        />
      )}

      {itens.length > 0 && (
        <section>
          <h2>
            {carregado.busca ? `Resultados para "${carregado.busca}"`
              : carregado.pasta
                ? (carregado.recursivo
                  ? `${ultimoTrecho(carregado.pasta)} e subpastas`
                  : ultimoTrecho(carregado.pasta))
                : 'Tudo'}
            <small>
              {itens.length}
              {!carregado.busca && !carregado.pasta && ` de ${contagem.total}`}
              {carregado.pasta && !carregado.recursivo && diretos > itens.length
                && ` de ${diretos}`}
            </small>
          </h2>
          {grupos.map((g) => (
            <div key={g.titulo || 'tudo'} className="grupo">
              {g.titulo && (
                <h3 className="grupo-titulo">{g.titulo}<small>{g.itens.length}</small></h3>
              )}
              <Grade
                itens={g.itens}
                aoAbrir={abrirComFila}
                selecao={selecao}
                aoSelecionar={selecionar}
                aoMarcar={marcarUm}
                visual={visual}
                ordem={ordem}
                dir={dir}
                aoOrdenar={ordenarPor}
              />
            </div>
          ))}
        </section>
      )}

      {!semNada && itens.length === 0 && subpastas.length === 0 && (
        <p className="vazio">{busca ? 'nada encontrado' : 'pasta vazia'}</p>
      )}

      {!semNada && itens.length === 0 && subpastas.length > 0 && !busca && (
        <p className="vazio">
          nenhum arquivo direto nesta pasta — o conteúdo está nas subpastas acima
        </p>
      )}
    </div>
  );
}

type PropsGrade = {
  itens: Midia[];
  aoAbrir: (c: string) => void;
  selecao: Set<number>;
  aoSelecionar: (id: number, e: React.MouseEvent) => void;
  aoMarcar: (id: number, campo: 'favorito' | 'revisado' | 'destaque', valor: boolean) => void;
  visual: Visual;
  ordem?: string;
  dir?: string;
  aoOrdenar?: (coluna: string) => void;
};

/**
 * Despachante das visões. Todas recebem as mesmas props e mantêm seleção,
 * favorito e "revisado" funcionando — trocar de visão não pode trocar o que
 * dá pra fazer.
 */
function Grade(p: PropsGrade) {
  if (p.visual === 'detalhes') return <Detalhes {...p} aoOrdenar={p.aoOrdenar} />;
  if (p.visual === 'icones') return <Icones {...p} />;
  if (p.visual === 'ladoALado') return <LadoALado {...p} />;
  return (
    <div className="grade">
      <AnimatePresence mode="popLayout" initial={false}>
      {p.itens.map((m, i) => (
        <Cartao
          key={m.id}
          indice={i}
          midia={m}
          aoAbrir={p.aoAbrir}
          selecionado={p.selecao.has(m.id)}
          modoSelecao={p.selecao.size > 0}
          aoSelecionar={p.aoSelecionar}
          aoMarcar={p.aoMarcar}
        />
      ))}
      </AnimatePresence>
    </div>
  );
}

type PropsCartao = {
  midia: Midia;
  aoAbrir: (c: string) => void;
  selecionado: boolean;
  modoSelecao: boolean;
  aoSelecionar: (id: number, e: React.MouseEvent) => void;
  aoMarcar: (id: number, campo: 'favorito' | 'revisado' | 'destaque', valor: boolean) => void;
};

function Cartao({
  midia, aoAbrir, selecionado, modoSelecao, aoSelecionar, aoMarcar, indice = 0,
}: PropsCartao & { indice?: number }) {
  const [visivel, setVisivel] = useState(false);
  const [falhou, setFalhou] = useState(false);
  const [info, setInfo] = useState<Midia>(midia);
  const ref = useRef<HTMLButtonElement>(null);

  // Só pede miniatura e metadados quando o cartão chega perto da tela.
  useEffect(() => {
    const el = ref.current;
    if (!el || visivel) return;
    const obs = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) { setVisivel(true); obs.disconnect(); }
    }, { rootMargin: '300px' });
    obs.observe(el);
    return () => obs.disconnect();
  }, [visivel]);

  useEffect(() => { setInfo(midia); setFalhou(false); }, [midia]);

  useEffect(() => {
    if (!visivel || info.sondado) return;
    let vivo = true;
    api.infoMidia(midia.id).then((m) => { if (vivo) setInfo(m); }).catch(() => undefined);
    return () => { vivo = false; };
  }, [visivel, info.sondado, midia.id]);

  const capa = useCapa(midia.id, visivel && midia.tipo === 'video' && !falhou);
  const dur = info.duracao ? duracaoCurta(info.duracao) : null;

  return (
    <motion.div
      className={`cartao ${selecionado ? 'sel' : ''} ${midia.revisado ? 'revisto' : ''}`
        + `${midia.veredito ? ` julgado ${midia.veredito}` : ''}`}
      title={`${midia.caminho}\n${tamanhoCurto(midia.tamanho)}`}
      data-id={midia.id}
      layout="position"
      initial={{ opacity: 0, y: 14, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      // Sair encolhendo é o que faz apagar PARECER apagar, em vez de a lista
      // simplesmente ter um buraco a menos no quadro seguinte.
      exit={{ opacity: 0, scale: 0.9, filter: 'blur(6px)', transition: { duration: 0.22 } }}
      transition={{
        type: 'spring',
        stiffness: 380,
        damping: 34,
        // A escada só vale pras primeiras fileiras: com 300 cartões, atrasar o
        // último em 6 segundos seria uma tela em branco, não uma animação.
        delay: Math.min(indice, 23) * 0.022,
      }}
      whileHover={{ y: -3, transition: { type: 'spring', stiffness: 500, damping: 26 } }}
    >
      <button
        ref={ref}
        className="cartao-alvo"
        // Com algo selecionado, o clique simples passa a selecionar: ficar
        // segurando Ctrl pra cada arquivo de um lote de trinta é tortura.
        onClick={(e) => {
          if (modoSelecao || e.ctrlKey || e.metaKey || e.shiftKey) aoSelecionar(midia.id, e);
          else aoAbrir(midia.caminho);
        }}
        onDoubleClick={() => aoAbrir(midia.caminho)}
      >
        <div className={`cartao-arte ${midia.tipo}`}>
          {midia.tipo === 'video' && visivel && !falhou ? (
            <img
              src={capa.src ?? undefined}
              alt=""
              onLoad={capa.terminou}
              onError={() => { capa.terminou(); setFalhou(true); }}
            />
          ) : (
            <span className="cartao-icone">{midia.tipo === 'audio' ? '♪' : '🎬'}</span>
          )}
          {dur && <span className="cartao-dur">{dur}</span>}
          {(info.faixas_audio ?? 0) > 1 && (
            <span className="cartao-faixas" title={`${info.faixas_audio} faixas de áudio`}>
              {info.faixas_audio} faixas
            </span>
          )}
          {midia.revisado > 0 && <span className="cartao-revisto" title="já revisado">✓</span>}
          {midia.veredito && (
            <span className={`cartao-veredito ${midia.veredito}`} title={`triagem: ${midia.veredito}`}>
              {midia.veredito === 'usar' ? 'usar'
                : midia.veredito === 'talvez' ? 'talvez' : 'descartar'}
            </span>
          )}
        </div>
        <div className="cartao-nome">{midia.nome}</div>
      </button>

      <span
        className={`cartao-caixa ${selecionado ? 'on' : ''}`}
        role="checkbox"
        aria-checked={selecionado}
        aria-label={`Selecionar ${midia.nome}`}
        tabIndex={0}
        onClick={(e) => { e.stopPropagation(); aoSelecionar(midia.id, e); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            aoSelecionar(midia.id, e as unknown as React.MouseEvent);
          }
        }}
      >{selecionado ? '✓' : ''}</span>

      <button
        className={`cartao-estrela ${midia.destaque ? 'on' : ''}`}
        title={midia.destaque ? 'Tirar da vitrine' : 'Pôr na vitrine, lá em cima'}
        onClick={(e) => { e.stopPropagation(); aoMarcar(midia.id, 'destaque', !midia.destaque); }}
      >{midia.destaque ? '★' : '☆'}</button>
    </motion.div>
  );
}
