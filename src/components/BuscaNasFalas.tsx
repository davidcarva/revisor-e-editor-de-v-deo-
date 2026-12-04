// O Ctrl+F da gameplay: o que foi DITO, em todos os arquivos transcritos.
//
// A busca da biblioteca acha arquivo pelo nome. Esta acha o momento pela fala:
// "em qual das gravações eu gritei 'não acredito'?". Clicar num resultado abre
// o vídeo naquele segundo, não no começo.
//
// Mostra também o ALCANCE da busca — quantos arquivos estão transcritos. Sem
// isso, "nada encontrado" num acervo com 4 de 251 transcritos pareceria
// "você nunca disse isso", quando é "eu ainda não li quase nada".
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, type AchadoNaFala } from '../lib/api';
import { duracaoCurta } from '../lib/tempo';

const POR_ARQUIVO = 4;

const tc = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
    : `${m}:${String(ss).padStart(2, '0')}`;
};

/** Grifa o termo na fala, sem diferenciar acento nem caixa — igual à busca. */
function grifar(texto: string, termo: string) {
  const tirar = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const base = tirar(texto);
  const alvo = tirar(termo.trim());
  if (!alvo) return texto;
  const partes: ReactNode[] = [];
  let i = 0;
  let k = 0;
  for (;;) {
    const j = base.indexOf(alvo, i);
    if (j < 0) break;
    partes.push(texto.slice(i, j));
    partes.push(<mark key={k++}>{texto.slice(j, j + alvo.length)}</mark>);
    i = j + alvo.length;
  }
  partes.push(texto.slice(i));
  return partes;
}

export function BuscaNasFalas({ busca, aoAbrir }: {
  busca: string;
  aoAbrir: (caminho: string, inicio?: number) => void;
}) {
  const [r, setR] = useState<{ trechos: AchadoNaFala[]; transcritos: number; arquivos: number; total: number } | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [abertos, setAbertos] = useState<Set<string>>(new Set());
  const pedido = useRef(0);

  useEffect(() => {
    const q = busca.trim();
    if (q.length < 2) { setR(null); return; }
    // Digitar rápido dispara buscas que voltam fora de ordem: só a última vale.
    const meu = ++pedido.current;
    setCarregando(true);
    const id = window.setTimeout(async () => {
      try {
        const res = await api.buscarNasFalas(q);
        if (meu === pedido.current) { setR(res); setAbertos(new Set()); }
      } catch { if (meu === pedido.current) setR(null); }
      finally { if (meu === pedido.current) setCarregando(false); }
    }, 280);
    return () => clearTimeout(id);
  }, [busca]);

  const porArquivo = useMemo(() => {
    const mapa = new Map<string, AchadoNaFala[]>();
    for (const t of r?.trechos ?? []) {
      if (!mapa.has(t.caminho)) mapa.set(t.caminho, []);
      mapa.get(t.caminho)!.push(t);
    }
    return [...mapa.entries()];
  }, [r]);

  if (busca.trim().length < 2) return null;

  return (
    <section className="nas-falas">
      <h2>
        Nas falas
        <small>
          {carregando && !r ? 'procurando…'
            : r ? `${r.total} ${r.total === 1 ? 'vez' : 'vezes'} em ${r.arquivos} `
              + `${r.arquivos === 1 ? 'arquivo' : 'arquivos'}` : ''}
        </small>
      </h2>

      {r && (
        <p className="falas-alcance">
          A busca alcança só o que foi transcrito: <b>{r.transcritos}</b>{' '}
          {r.transcritos === 1 ? 'arquivo' : 'arquivos'}. Transcreva o resto em
          "Preparar… › Transcrever também".
        </p>
      )}

      {r && r.trechos.length === 0 && !carregando && (
        <p className="vazio">ninguém disse "{busca.trim()}" nos arquivos transcritos</p>
      )}

      {porArquivo.map(([caminho, lista]) => {
        const aberto = abertos.has(caminho);
        const mostrar = aberto ? lista : lista.slice(0, POR_ARQUIVO);
        return (
          <div className="falas-arquivo" key={caminho}>
            <div className="falas-cabeca">
              <strong title={caminho}>{lista[0].arquivo}</strong>
              <span>
                {duracaoCurta(lista[0].duracao)} · {lista[0].no_arquivo}×
                {lista[0].no_arquivo > lista.length && ` (mostrando ${lista.length})`}
              </span>
            </div>
            <ul>
              {mostrar.map((t) => (
                <li key={t.id}>
                  <button onClick={() => aoAbrir(t.caminho, t.t_in)} title="Abrir neste momento">
                    <span className="falas-tc">{tc(t.t_in)}</span>
                    <span className="falas-faixa" style={{ color: t.cor ?? undefined }}>
                      {t.faixa ?? ''}
                    </span>
                    <span className="falas-texto">{grifar(t.texto, busca)}</span>
                  </button>
                </li>
              ))}
            </ul>
            {lista.length > POR_ARQUIVO && (
              <button
                className="falas-mais"
                onClick={() => setAbertos((s) => {
                  const n = new Set(s);
                  if (n.has(caminho)) n.delete(caminho); else n.add(caminho);
                  return n;
                })}
              >{aberto ? 'mostrar menos' : `mais ${lista.length - POR_ARQUIVO}`}</button>
            )}
          </div>
        );
      })}
    </section>
  );
}
