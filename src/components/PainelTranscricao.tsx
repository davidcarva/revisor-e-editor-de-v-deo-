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
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type Faixa, type Fala, type Fonte } from '../lib/api';
import { type Base, baseDoArquivo, duracaoCurta, tcDaOrigem } from '../lib/tempo';
import type { Player } from '../lib/player';

type Props = {
  fonte: Fonte;
  player: Player;
  aoAvisar: (msg: string) => void;
  aoFechar: () => void;
};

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

export function PainelTranscricao({ fonte, player, aoAvisar, aoFechar }: Props) {
  const [falas, setFalas] = useState<Fala[]>([]);
  const [busca, setBusca] = useState('');
  const [achados, setAchados] = useState<Fala[]>([]);
  const [indiceAchado, setIndiceAchado] = useState(0);
  const [tempo, setTempo] = useState(0);
  const [ocupado, setOcupado] = useState(false);
  // Estado, não só ref: o botão "Seguir o vídeo" precisa aparecer aceso quando
  // você soltou a lista, senão não há como saber que ela parou de acompanhar.
  const [seguindo, setSeguindo] = useState(true);
  const corpo = useRef<HTMLDivElement>(null);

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
    setSeguindo(true);
    player.buscar(f.t_in);
  }, [player]);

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
                base={base}
                inicioTc={fonte.start_timecode}
                aoClicar={aoClicarFala}
              />
            ))}
          </div>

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
  fala, coluna, colunas, cor, atual, achada, achadaAtual, base, inicioTc, aoClicar,
}: {
  fala: Fala; coluna: number; colunas: string; cor: string;
  atual: boolean; achada: boolean; achadaAtual: boolean;
  base: Base; inicioTc: string; aoClicar: (f: Fala) => void;
}) {
  const tc = tcDaOrigem(fala.t_in, base, inicioTc);
  return (
    <div className="fala-linha" data-fala={fala.id} style={{ gridTemplateColumns: colunas }}>
      <button
        className={`fala ${atual ? 'atual' : ''} ${achada ? 'achada' : ''} ${achadaAtual ? 'achada-atual' : ''}`}
        style={{ gridColumn: coluna + 1, borderLeftColor: cor }}
        onClick={() => aoClicar(fala)}
        title={`${tc} · ${duracaoCurta(fala.t_out - fala.t_in, true)} — clique pra levar o vídeo até aqui`}
      >
        <span className="fala-tc">{tc.slice(0, 8)}</span>
        <span className="fala-texto">{fala.texto}</span>
      </button>
    </div>
  );
});

const corDaFaixa = (faixas: Faixa[], col: number) => faixas[col]?.color ?? '#4f9cf0';
