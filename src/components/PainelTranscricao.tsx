// Painel de transcrição, uma coluna por faixa.
//
// Cada microfone é uma faixa, então uma coluna por faixa é uma coluna por pessoa
// — a atribuição de fala sai correta sem diarização nenhuma.
//
// A transcrição INTEIRA é carregada de uma vez, e a lista rola livre, sem
// depender do vídeo. Antes só vinham as falas de alguns minutos em volta da
// agulha: rolar não trazia nada novo, e pra ler outra parte era preciso mover o
// vídeo — a transcrição era escrava do player, quando o ponto dela é o
// contrário: ler pra achar, e só então assistir.
//
// O medo antigo era "carregar tudo mata a interface". Medido: 3h20 de
// gravação dão 3.660 falas, 360 KB, 9 ms pra baixar, e rolam a 60 fps. As
// linhas são memorizadas: a agulha andando só redesenha a fala que acendeu e a
// que apagou. (`content-visibility` foi testado e PIORAVA a rolagem — ver o
// comentário em `.fala-linha`, no styles.css.)
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, PAPEIS, type Faixa, type Fala, type Fonte, type Marcador, type Papel } from '../lib/api';
import { type Base, baseDoArquivo, corDoMarcador, duracaoCurta, tcDaOrigem } from '../lib/tempo';
import type { Player } from '../lib/player';

type Props = {
  fonte: Fonte;
  player: Player;
  aoAvisar: (msg: string) => void;
  aoFechar: () => void;
  /** Marcações nascidas da transcrição que estão visíveis — acendem as falas. */
  marcas: Marcador[];
  /** Cria uma marcação a partir do texto selecionado. */
  aoMarcar: (m: Partial<Marcador>) => Promise<Marcador | null>;
};

/** O que está selecionado na lista, já traduzido pra tempo do vídeo. */
type TrechoSelecionado = {
  texto: string;
  primeira: Fala;
  ultima: Fala;
  /** Posição do texto dentro da primeira/última fala, em caracteres. */
  deChar: number;
  ateChar: number;
  x: number;
  y: number;
};

/**
 * Índice da palavra em que cai o caractere `pos` do texto da fala.
 * A fala é as palavras juntadas com espaço, então contar as palavras antes da
 * posição dá o índice — sem precisar casar texto com texto.
 */
function palavraEm(texto: string, pos: number, fim = false) {
  const antes = texto.slice(0, pos);
  const n = antes.trim() ? antes.trim().split(/\s+/).length : 0;
  // Se a posição cai no meio de uma palavra, ela é a última contada. No FIM da
  // seleção, parar logo depois de um espaço quer dizer a palavra anterior.
  return /\S$/.test(antes) || fim ? Math.max(0, n - 1) : n;
}

/** Posição do `no`/`offset` dentro do texto da fala que o contém. */
function posicaoNaFala(no: Node, offset: number, fim: boolean): number {
  const el = no.nodeType === Node.ELEMENT_NODE ? no as Element : no.parentElement;
  const texto = el?.closest('.fala-texto');
  // Começou (ou terminou) no timecode, não no texto: pega a fala inteira.
  if (!texto) return fim ? Number.MAX_SAFE_INTEGER : 0;
  return no.nodeType === Node.TEXT_NODE ? offset : (fim ? Number.MAX_SAFE_INTEGER : 0);
}

const ROTULO_NOTA = 'Nota';
const TECLAS: Record<string, Papel> = Object.fromEntries(
  PAPEIS.map((p) => [p.tecla.toLowerCase(), p.papel]));

/** Índice da última fala que começa até `t` — busca binária, lista ordenada. */
function indiceEm(falas: Fala[], t: number) {
  let lo = 0;
  let hi = falas.length - 1;
  let achou = -1;
  while (lo <= hi) {
    const meio = (lo + hi) >> 1;
    if (falas[meio].t_in <= t) { achou = meio; lo = meio + 1; } else hi = meio - 1;
  }
  return achou;
}

export function PainelTranscricao({ fonte, player, aoAvisar, aoFechar, marcas, aoMarcar }: Props) {
  const [falas, setFalas] = useState<Fala[]>([]);
  const [busca, setBusca] = useState('');
  const [achados, setAchados] = useState<Fala[]>([]);
  const [indiceAchado, setIndiceAchado] = useState(0);
  const [tempo, setTempo] = useState(0);
  const [ocupado, setOcupado] = useState(false);
  // Estado, não só ref: o botão "Seguir o vídeo" precisa aparecer aceso quando
  // você soltou a lista, senão não há como saber que ela parou de acompanhar.
  const [seguindo, setSeguindo] = useState(true);
  const [trecho, setTrecho] = useState<TrechoSelecionado | null>(null);
  const corpo = useRef<HTMLDivElement>(null);
  const barra = useRef<HTMLDivElement>(null);
  // Centrada na seleção, mas sem vazar da janela: a última coluna fica colada
  // na borda direita, e metade da barra sumiria.
  useLayoutEffect(() => {
    const el = barra.current;
    if (!el || !trecho) return;
    const meia = el.offsetWidth / 2;
    const x = Math.min(Math.max(trecho.x, meia + 8), window.innerWidth - meia - 8);
    el.style.left = `${x}px`;
  }, [trecho]);

  const base = useMemo(() => baseDoArquivo(fonte.fps, fonte.start_timecode),
    [fonte.fps, fonte.start_timecode]);
  const faixas = useMemo(
    () => fonte.tracks.filter((t) => t.kind === 'audio').sort((a, b) => a.ord - b.ord),
    [fonte.tracks]);
  const colunaDa = useMemo(() => {
    const m = new Map<number, number>();
    faixas.forEach((f, i) => m.set(f.id, i));
    return m;
  }, [faixas]);

  const emAndamento = faixas.some((f) =>
    ['na fila', 'carregando modelo', 'transcrevendo'].includes(f.transc_status));
  const alguemPronto = faixas.some((f) => f.transc_status === 'pronta');
  // Muda quando uma faixa termina: aí a lista precisa vir de novo.
  const assinaturaFaixas = faixas.map((f) => `${f.id}:${f.transc_status}`).join('|');

  // Acompanha a agulha só de longe: um tique por segundo basta pra acender a
  // fala certa, e refazer a lista a cada quadro seria desperdício.
  useEffect(() => {
    let ultimo = -999;
    return player.assinarTempo((t) => {
      if (Math.abs(t - ultimo) < 0.5) return;
      ultimo = t;
      setTempo(t);
    });
  }, [player]);

  const carregar = useCallback(async () => {
    if (!alguemPronto) { setFalas([]); return; }
    try {
      const r = await api.transcricao(fonte.id, 0, Math.max(1, fonte.duration_s) + 1);
      setFalas(r.trechos);
    } catch { /* transcrição ainda não existe */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fonte.id, fonte.duration_s, alguemPronto, assinaturaFaixas]);

  useEffect(() => { carregar(); }, [carregar]);

  // Busca com atraso: digitar não deve disparar uma consulta por tecla.
  useEffect(() => {
    const q = busca.trim();
    if (!q) { setAchados([]); return; }
    const id = window.setTimeout(async () => {
      try {
        const r = await api.buscarNaTranscricao(fonte.id, q);
        setAchados(r.trechos);
        setIndiceAchado(0);
      } catch { setAchados([]); }
    }, 250);
    return () => clearTimeout(id);
  }, [busca, fonte.id]);

  const rolarAte = (id: number, suave = true) => {
    const el = corpo.current?.querySelector(`[data-fala="${id}"]`);
    el?.scrollIntoView({ block: 'center', behavior: suave ? 'smooth' : 'auto' });
  };

  /**
   * Ir até um achado da busca: a LISTA vai até ele sempre; o vídeo só vai se
   * você pedir (Enter). Ler o achado no contexto, sem tirar o vídeo de onde
   * está, é o uso comum.
   */
  const irParaAchado = (i: number, moverVideo: boolean) => {
    if (!achados.length) return;
    const n = ((i % achados.length) + achados.length) % achados.length;
    setIndiceAchado(n);
    if (moverVideo) {
      setSeguindo(true);
      player.buscar(achados[n].t_in);
    } else {
      setSeguindo(false);
      rolarAte(achados[n].id);
    }
  };

  // A fala corrente sai de uma busca binária, não de comparar todas a cada tique.
  const atualId = useMemo(() => {
    const i = indiceEm(falas, tempo);
    if (i < 0) return null;
    // Pega a fala que contém o instante; se a última começada já acabou, a
    // corrente é ela mesma até a próxima começar — a lista não fica sem destaque
    // entre duas falas.
    return falas[i].id;
  }, [falas, tempo]);

  // Seguindo o vídeo, a lista vai até a fala corrente quando ela MUDA, não a
  // cada tique — e só se você não soltou a lista.
  useEffect(() => {
    if (!seguindo || atualId == null) return;
    rolarAte(atualId);
  }, [atualId, seguindo]);

  // Ao abrir, vai direto pra onde o vídeo está, sem animar 3 horas de rolagem.
  const primeiraVez = useRef(true);
  useEffect(() => {
    if (!falas.length || atualId == null || !primeiraVez.current) return;
    primeiraVez.current = false;
    requestAnimationFrame(() => rolarAte(atualId, false));
  }, [falas.length, atualId]);
  useEffect(() => { primeiraVez.current = true; }, [fonte.id]);

  // Qualquer gesto de rolar com a mão solta a lista do vídeo.
  const soltar = useCallback(() => setSeguindo(false), []);

  const transcrever = async (refazer: boolean) => {
    setOcupado(true);
    try {
      await api.transcrever(fonte.id, { refazer });
      aoAvisar('transcrevendo na GPU — as faixas saem uma de cada vez');
    } catch (e) { aoAvisar(String((e as Error).message)); }
    finally { setOcupado(false); }
  };

  const marcados = useMemo(() => new Set(achados.map((f) => f.id)), [achados]);
  const achadoAtualId = achados[indiceAchado]?.id ?? null;

  const aoClicarFala = useCallback((f: Fala) => {
    // Soltar o mouse no fim de uma seleção também dispara clique: aí o gesto
    // era selecionar texto, não levar o vídeo até lá.
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    setSeguindo(true);
    player.buscar(f.t_in);
  }, [player]);

  // ------------------------------------------------ marcar pela seleção

  const falaPorId = useMemo(() => new Map(falas.map((f) => [f.id, f])), [falas]);

  /** Lê a seleção do navegador e, se ela está nas falas, guarda como trecho. */
  const lerSelecao = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !corpo.current) { setTrecho(null); return; }
    const r = sel.getRangeAt(0);
    if (!corpo.current.contains(r.commonAncestorContainer)) { setTrecho(null); return; }
    const texto = sel.toString().replace(/\s+/g, ' ').trim();
    if (!texto) { setTrecho(null); return; }
    const idDe = (n: Node) => {
      const el = n.nodeType === Node.ELEMENT_NODE ? n as Element : n.parentElement;
      return Number(el?.closest('[data-fala]')?.getAttribute('data-fala'));
    };
    let primeira = falaPorId.get(idDe(r.startContainer));
    let ultima = falaPorId.get(idDe(r.endContainer));
    // Arrastar até a borda de uma linha às vezes termina no contêiner, fora de
    // qualquer fala: aí vale a fala onde a seleção começou.
    if (!primeira && ultima) primeira = ultima;
    if (!ultima && primeira) ultima = primeira;
    if (!primeira || !ultima) { setTrecho(null); return; }
    const caixa = r.getBoundingClientRect();
    setTrecho({
      texto, primeira, ultima,
      deChar: posicaoNaFala(r.startContainer, r.startOffset, false),
      ateChar: posicaoNaFala(r.endContainer, r.endOffset, true),
      x: caixa.left + caixa.width / 2,
      y: caixa.top,
    });
  }, [falaPorId]);

  /**
   * Cria a marcação do trecho selecionado. O tempo sai da PALAVRA, não da fala:
   * uma fala tem até ~8 s, e marcar o começo dela quando a frase que importa
   * está no fim jogaria o corte segundos antes do lugar.
   */
  const marcarTrecho = useCallback(async (papel: Papel) => {
    if (!trecho) return;
    const { primeira, ultima, deChar, ateChar, texto } = trecho;
    let t_in = primeira.t_in;
    let t_out = ultima.t_out;
    try {
      const [p1, p2] = await Promise.all([
        api.palavras(primeira.id),
        ultima.id === primeira.id ? null : api.palavras(ultima.id),
      ]);
      const pIni = p1.palavras;
      const pFim = (p2 ?? p1).palavras;
      const iIni = palavraEm(primeira.texto, Math.min(deChar, primeira.texto.length));
      const iFim = palavraEm(ultima.texto, Math.min(ateChar, ultima.texto.length), true);
      if (pIni[iIni]) t_in = pIni[iIni][0];
      if (pFim[Math.max(0, iFim)]) t_out = pFim[Math.max(0, iFim)][1];
    } catch { /* sem tempo por palavra: fica o da fala inteira */ }
    if (t_out <= t_in) t_out = Math.max(ultima.t_out, t_in + 0.5);

    const m = await aoMarcar({
      t_in, t_out, text: texto, kind: papel,
      track_id: primeira.track_id, origem: 'transcricao',
    });
    if (!m) return;
    window.getSelection()?.removeAllRanges();
    setTrecho(null);
    const nome = papel === 'log' ? ROTULO_NOTA : PAPEIS.find((p) => p.papel === papel)?.rotulo;
    aoAvisar(`${nome} marcada pela transcrição${m.pai_id ? ' — ligada ao problema em aberto' : ''}`);
  }, [trecho, aoMarcar, aoAvisar]);

  // Com texto selecionado, as teclas de papel marcam O TRECHO, não o ponto da
  // agulha. Escuta na captura pra chegar antes do teclado do player, que está
  // na mesma janela e marcaria o instante atual.
  useEffect(() => {
    if (!trecho) return;
    const aoTeclar = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const k = e.key.toLowerCase();
      if (k === 'escape') {
        e.stopPropagation();
        window.getSelection()?.removeAllRanges();
        setTrecho(null);
        return;
      }
      const papel = k === 'n' ? 'log' : TECLAS[k];
      if (!papel) return;
      e.preventDefault();
      e.stopPropagation();
      marcarTrecho(papel as Papel);
    };
    window.addEventListener('keydown', aoTeclar, true);
    return () => window.removeEventListener('keydown', aoTeclar, true);
  }, [trecho, marcarTrecho]);

  // A seleção some quando você clica em outro lugar; a barrinha vai junto.
  useEffect(() => {
    const mudou = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) setTrecho(null);
    };
    document.addEventListener('selectionchange', mudou);
    return () => document.removeEventListener('selectionchange', mudou);
  }, []);

  // Qual fala cada marcação da transcrição cobre — e de que papel, pra cor.
  const corMarcada = useMemo(() => {
    const m = new Map<number, string>();
    if (!marcas.length || !falas.length) return m;
    for (const mk of marcas) {
      const fim = mk.t_out ?? mk.t_in;
      // Começa 30 s antes: a lista é ordenada pelo INÍCIO, e uma fala longa de
      // outra faixa pode ter começado antes e ainda estar rolando no ponto marcado.
      let i = Math.max(0, indiceEm(falas, mk.t_in - 30));
      for (; i < falas.length && falas[i].t_in <= fim; i++) {
        const f = falas[i];
        if (f.t_out < mk.t_in) continue;
        if (mk.track_id != null && f.track_id !== mk.track_id) continue;
        m.set(f.id, corDoMarcador(mk.color));
      }
    }
    return m;
  }, [marcas, falas]);

  const colunas = `repeat(${Math.max(1, faixas.length)}, 1fr)`;

  return (
    <aside className="transcricao">
      <header className="transc-topo">
        <strong>Transcrição</strong>
        <input
          className="busca"
          placeholder="buscar na fala…"
          value={busca}
          onChange={(e) => setBusca(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            // Enter: próximo achado e o VÍDEO vai junto. ↓/↑: só a lista anda.
            if (e.key === 'Enter') irParaAchado(indiceAchado + (e.shiftKey ? -1 : 1), true);
            if (e.key === 'ArrowDown') { e.preventDefault(); irParaAchado(indiceAchado + 1, false); }
            if (e.key === 'ArrowUp') { e.preventDefault(); irParaAchado(indiceAchado - 1, false); }
            if (e.key === 'Escape') { setBusca(''); e.currentTarget.blur(); }
          }}
          title="Enter leva o vídeo até o achado · ↓ ↑ só rolam a lista"
        />
        {busca.trim() && (
          <span className="achados">
            <button onClick={() => irParaAchado(indiceAchado - 1, false)} disabled={!achados.length}>‹</button>
            {achados.length ? `${indiceAchado + 1}/${achados.length}` : '0'}
            <button onClick={() => irParaAchado(indiceAchado + 1, false)} disabled={!achados.length}>›</button>
          </span>
        )}
        <button className="fechar" onClick={aoFechar} title="Fechar a transcrição">✕</button>
      </header>

      {faixas.some((f) => f.transc_status === 'erro') && (
        <div className="transc-erro">
          {faixas.find((f) => f.transc_status === 'erro')?.transc_erro}
        </div>
      )}

      {!alguemPronto && !emAndamento && (
        <div className="transc-vazio">
          <p>Nenhuma faixa transcrita ainda.</p>
          <p className="detalhe">
            Roda na GPU, uma faixa de cada vez, a ~26× o tempo real — uma gravação
            de 1 h sai em pouco mais de 2 minutos por faixa.
          </p>
          <button className="primario" disabled={ocupado} onClick={() => transcrever(false)}>
            Transcrever {faixas.length} faixas
          </button>
        </div>
      )}

      {emAndamento && (
        <div className="transc-andamento">
          {faixas.map((f) => (
            <div key={f.id} className="transc-linha">
              <span className="cor" style={{ background: f.color ?? '#4f9cf0' }} />
              <span className="nome">{f.label}</span>
              <span className="estado">
                {f.transc_status === 'transcrevendo'
                  ? `${(f.transc_progresso * 100).toFixed(0)}%`
                  : f.transc_status}
              </span>
              <div className="barra"><i style={{ width: `${f.transc_progresso * 100}%` }} /></div>
            </div>
          ))}
          <button onClick={() => api.cancelarTranscricao(fonte.id)}>Cancelar</button>
        </div>
      )}

      {alguemPronto && (
        <>
          <div className="transc-cabecalho" style={{ gridTemplateColumns: colunas }}>
            {faixas.map((f) => (
              <span key={f.id} className="col-nome" title={f.label}>
                <i style={{ background: f.color ?? '#4f9cf0' }} />
                {f.label}
              </span>
            ))}
          </div>

          <div
            className="transc-corpo"
            ref={corpo}
            onWheel={soltar}
            onTouchMove={soltar}
            // Clicar na barra de rolagem cai no próprio contêiner, não numa fala.
            onPointerDown={(e) => { if (e.target === e.currentTarget) soltar(); }}
            onMouseUp={() => requestAnimationFrame(lerSelecao)}
            onKeyDown={(e) => {
              if (['PageDown', 'PageUp', 'Home', 'End'].includes(e.key)) soltar();
            }}
            tabIndex={-1}
          >
            {falas.length === 0 && <p className="vazio">carregando a transcrição…</p>}
            {falas.map((f) => (
              <LinhaFala
                key={f.id}
                fala={f}
                coluna={colunaDa.get(f.track_id) ?? 0}
                colunas={colunas}
                cor={corDaFaixa(faixas, colunaDa.get(f.track_id) ?? 0)}
                atual={f.id === atualId}
                achada={marcados.has(f.id)}
                achadaAtual={f.id === achadoAtualId}
                marcada={corMarcada.get(f.id) ?? null}
                base={base}
                inicioTc={fonte.start_timecode}
                aoClicar={aoClicarFala}
              />
            ))}
          </div>

          {trecho && (
            <div
              ref={barra}
              className="marcar-trecho"
              style={{ left: trecho.x, top: trecho.y }}
              // Clicar nos botões não pode desfazer a seleção antes do clique.
              onMouseDown={(e) => e.preventDefault()}
            >
              <button onClick={() => marcarTrecho('log')} title="Nota sem papel (N)">
                <kbd>N</kbd>{ROTULO_NOTA}
              </button>
              {PAPEIS.map((p) => (
                <button
                  key={p.papel}
                  className={p.papel}
                  onClick={() => marcarTrecho(p.papel)}
                  title={`${p.rotulo} (${p.tecla}) — ${p.dica}`}
                ><kbd>{p.tecla}</kbd>{p.rotulo}</button>
              ))}
            </div>
          )}

          <footer className="transc-rodape">
            <span>{falas.length.toLocaleString('pt-BR')} falas</span>
            <button
              className={seguindo ? '' : 'acender'}
              onClick={() => {
                setSeguindo(true);
                if (atualId != null) rolarAte(atualId);
              }}
              title={seguindo
                ? 'A lista está acompanhando o vídeo'
                : 'A lista está solta — clique pra voltar a acompanhar o vídeo'}
            >{seguindo ? 'Seguindo o vídeo' : 'Seguir o vídeo'}</button>
            <button disabled={ocupado || emAndamento} onClick={() => transcrever(true)}>
              Refazer
            </button>
          </footer>
        </>
      )}
    </aside>
  );
}

/**
 * Uma fala. Memorizada: com 3.660 delas na lista, a agulha andando só pode
 * redesenhar as duas cujo `atual` mudou, não todas.
 */
const LinhaFala = memo(function LinhaFala({
  fala, coluna, colunas, cor, atual, achada, achadaAtual, marcada, base, inicioTc, aoClicar,
}: {
  fala: Fala; coluna: number; colunas: string; cor: string;
  atual: boolean; achada: boolean; achadaAtual: boolean; marcada: string | null;
  base: Base; inicioTc: string; aoClicar: (f: Fala) => void;
}) {
  const tc = tcDaOrigem(fala.t_in, base, inicioTc);
  return (
    <div className="fala-linha" data-fala={fala.id} style={{ gridTemplateColumns: colunas }}>
      {/* div, não <button>: texto dentro de botão não se deixa selecionar, e
          selecionar é como se marca um trecho pela transcrição. */}
      <div
        role="button"
        className={`fala ${atual ? 'atual' : ''} ${achada ? 'achada' : ''} ${achadaAtual ? 'achada-atual' : ''}`
          + `${marcada ? ' marcada' : ''}`}
        style={{
          gridColumn: coluna + 1, borderLeftColor: cor,
          ...(marcada ? { '--cor-marca': marcada } as React.CSSProperties : {}),
        }}
        onClick={() => aoClicar(fala)}
        title={`${tc} · ${duracaoCurta(fala.t_out - fala.t_in, true)} — clique leva o vídeo até aqui; selecione o texto pra marcar`}
      >
        <span className="fala-tc">{tc.slice(0, 8)}</span>
        <span className="fala-texto">{fala.texto}</span>
      </div>
    </div>
  );
});

const corDaFaixa = (faixas: Faixa[], col: number) => faixas[col]?.color ?? '#4f9cf0';
