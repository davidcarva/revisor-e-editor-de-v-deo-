// Transforma as marcações num roteiro colável.
//
// Escreve DUAS versões no clipboard: `text/html` e `text/plain`. O Google Docs
// (e o Word, e o Notion) colam a versão HTML e preservam negrito e estrutura;
// quem só entende texto puro recebe a outra. Colar um texto plano com timecodes
// soltos daria uma parede ilegível — a ideia é que dê pra ir lendo.
import { PAPEIS, type Fonte, type Marcador } from './api';
import { type Base, corDoMarcador, duracaoCurta, tcDaOrigem } from './tempo';

const ROTULO: Record<string, string> = Object.fromEntries(
  PAPEIS.map((p) => [p.papel, p.rotulo]),
);

/**
 * Arruma as marcações em árvore: o que responde a um problema entra embaixo
 * dele.
 *
 * É o que transforma uma lista de timecodes num roteiro. A estrutura "surgiu
 * tal coisa, logo tal coisa teve que rolar, e aquilo não resolveu" não existe
 * numa lista plana — existe no vínculo.
 */
export function emArvore(marcadores: Marcador[]) {
  const filhos = new Map<number, Marcador[]>();
  for (const m of marcadores) {
    if (m.pai_id == null) continue;
    if (!filhos.has(m.pai_id)) filhos.set(m.pai_id, []);
    filhos.get(m.pai_id)!.push(m);
  }
  // Um filho cujo pai ficou de fora do filtro vira raiz: melhor aparecer solto
  // no roteiro do que sumir dele.
  const raizes = marcadores.filter((m) => m.pai_id == null
    || !marcadores.some((x) => x.id === m.pai_id));
  return raizes.map((m) => ({ m, filhos: filhos.get(m.id) ?? [] }));
}

export const escapar = (s: string) => s
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

type Opcoes = { fonte: Fonte; base: Base; marcadores: Marcador[] };

export function roteiroHtml({ fonte, base, marcadores }: Opcoes): string {
  const uma = (m: Marcador, dentro: boolean) => {
    const de = tcDaOrigem(m.t_in, base, fonte.start_timecode);
    const temFim = m.t_out != null && m.t_out > m.t_in;
    const faixa = temFim
      ? `${de} → ${tcDaOrigem(m.t_out as number, base, fonte.start_timecode)}`
      : de;
    const dur = temFim ? ` <span style="color:#888">(${duracaoCurta((m.t_out as number) - m.t_in, true)})</span>` : '';
    const texto = escapar(m.text).replace(/\n/g, '<br>');
    const nota = m.comment ? `<br><span style="color:#666">${escapar(m.comment)}</span>` : '';
    // A cor vira uma barrinha antes do timecode: sobrevive à colagem e mantém a
    // leitura de "isto é corte / isto é erro" que você deu na hora de marcar.
    const marca = `<span style="color:${corDoMarcador(m.color)}">▍</span>`;
    const papel = ROTULO[m.kind] && m.kind !== 'log'
      ? `<b style="color:${corDoMarcador(m.color)}">${ROTULO[m.kind]}</b> · ` : '';
    const recuo = dentro ? 'margin:0 0 8px 22px' : 'margin:0 0 8px 0';
    return `<p style="${recuo}">${marca} ${papel}<b>${faixa}</b>${dur}<br>${texto}${nota}</p>`;
  };

  const linhas = emArvore(marcadores)
    .map(({ m, filhos }) => [uma(m, false), ...filhos.map((f) => uma(f, true))].join('\n'))
    .join('\n');

  return `<h2 style="margin:0 0 2px 0">${escapar(fonte.name)}</h2>
<p style="margin:0 0 14px 0;color:#777">${duracaoCurta(fonte.duration_s)} · ${marcadores.length} marcações</p>
${linhas}`;
}

export function roteiroTexto({ fonte, base, marcadores }: Opcoes): string {
  const uma = (m: Marcador, dentro: boolean) => {
    const de = tcDaOrigem(m.t_in, base, fonte.start_timecode);
    const temFim = m.t_out != null && m.t_out > m.t_in;
    const faixa = temFim
      ? `${de} → ${tcDaOrigem(m.t_out as number, base, fonte.start_timecode)} (${duracaoCurta((m.t_out as number) - m.t_in, true)})`
      : de;
    const recuo = dentro ? '    ' : '';
    const papel = ROTULO[m.kind] && m.kind !== 'log' ? `${ROTULO[m.kind].toUpperCase()}  ` : '';
    // Marcar por tecla deixa o texto vazio de propósito (a frase vem depois).
    // Sem esta guarda, cada marcação ainda sem frase viraria uma linha em branco
    // recuada no que você cola no Docs.
    const corpo = m.text.trim()
      ? `\n${recuo}    ${m.text.split('\n').join(`\n${recuo}    `)}` : '';
    return `${recuo}${dentro ? '└ ' : ''}${papel}${faixa}${corpo}`
      + (m.comment ? `\n${recuo}    — ${m.comment}` : '');
  };

  const linhas = emArvore(marcadores)
    .map(({ m, filhos }) => [uma(m, false), ...filhos.map((f) => uma(f, true))].join('\n'));
  return [
    fonte.name,
    `${duracaoCurta(fonte.duration_s)} · ${marcadores.length} marcações`,
    '',
    ...linhas,
  ].join('\n');
}

/**
 * Copia com as duas versões. `navigator.clipboard.write` precisa de contexto
 * seguro — no Electron e em localhost temos; se faltar, cai no texto puro, que
 * ainda serve.
 */
export async function copiarRoteiro(opcoes: Opcoes): Promise<'rico' | 'texto'> {
  return copiarRico(roteiroHtml(opcoes), roteiroTexto(opcoes));
}

/** As duas versões no clipboard: HTML pra quem entende, texto pra quem não. */
export async function copiarRico(html: string, texto: string): Promise<'rico' | 'texto'> {
  try {
    const item = new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([texto], { type: 'text/plain' }),
    });
    await navigator.clipboard.write([item]);
    return 'rico';
  } catch {
    await navigator.clipboard.writeText(texto);
    return 'texto';
  }
}
