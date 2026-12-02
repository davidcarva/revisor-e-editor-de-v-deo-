// Fila de preparo: deixa vários arquivos prontos de uma vez, sem você esperar
// cada um na hora de abrir.
//
// Um de cada vez, de propósito. O ffmpeg já usa todos os núcleos e a NVENC tem
// um número fixo de sessões: rodar quatro conversões juntas não termina antes,
// só deixa a máquina inutilizável enquanto isso. Em série, dá pra continuar
// assistindo um vídeo enquanto a fila trabalha atrás.
//
// O preparo tem dois tamanhos, e a diferença é gigante em disco:
//
//   áudio   — separa as faixas (.m4a) e desenha as ondas (.pks). É o que faz o
//             mixer de várias faixas existir, e custa ~100 MB por hora.
//   revisão — o acima MAIS a versão convertida do vídeo e as miniaturas da
//             régua. Custa ~1,5 GB por hora.
//
// E, por cima de qualquer um dos dois, a transcrição. Ela não custa disco —
// custa GPU, uns 2 minutos por hora de gravação. É o que transforma o acervo
// num texto pesquisável: achar o momento lendo, em vez de assistindo.
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as ingest from './ingest.mjs';
import * as transcricao from './transcricao.mjs';
import * as db from './db.mjs';

export const events = new EventEmitter();

/** @type {{caminho:string, nome:string, comVideo:boolean, estado:string, sourceId:number|null, erro:string|null}[]} */
const itens = [];
let rodando = false;
let cancelado = false;

const publico = (i) => ({
  caminho: i.caminho, nome: i.nome, comVideo: i.comVideo, transcrever: i.transcrever,
  estado: i.estado, etapa: i.etapa, sourceId: i.sourceId, erro: i.erro,
});

export function estado() {
  const feitos = itens.filter((i) => i.estado === 'pronto' || i.estado === 'erro').length;
  return {
    rodando,
    total: itens.length,
    feitos,
    atual: itens.find((i) => i.estado === 'preparando')?.nome ?? null,
    etapa: itens.find((i) => i.estado === 'preparando')?.etapa ?? null,
    itens: itens.map(publico),
  };
}

function avisar() { events.emit('fila', estado()); }

/**
 * Põe caminhos na fila. Repetir um caminho que já está lá não duplica — e se
 * ele já passou, entra de novo, porque pedir duas vezes costuma significar
 * "agora com vídeo também".
 */
export function enfileirar(caminhos, { comVideo = false, transcrever = false } = {}) {
  let novos = 0;
  for (const bruto of caminhos) {
    const caminho = path.resolve(String(bruto));
    const pendente = itens.find((i) => i.caminho === caminho
      && (i.estado === 'esperando' || i.estado === 'preparando'));
    if (pendente) {
      // Já na fila: só promove, nunca rebaixa.
      if (comVideo && !pendente.comVideo) pendente.comVideo = true;
      if (transcrever && !pendente.transcrever) pendente.transcrever = true;
      continue;
    }
    itens.push({
      caminho, nome: path.basename(caminho), comVideo, transcrever,
      estado: 'esperando', etapa: null, sourceId: null, erro: null,
    });
    novos++;
  }
  cancelado = false;
  avisar();
  if (!rodando) processar();
  return { novos, ...estado() };
}

export function cancelar() {
  cancelado = true;
  for (const i of itens) if (i.estado === 'esperando') i.estado = 'cancelado';
  const atual = itens.find((i) => i.estado === 'preparando');
  if (atual?.sourceId != null) {
    ingest.cancel(atual.sourceId);
    transcricao.cancelar(atual.sourceId);
  }
  avisar();
  return estado();
}

/** Tira da lista o que já acabou — a fila vira histórico se ninguém limpar. */
export function limpar() {
  for (let i = itens.length - 1; i >= 0; i--) {
    if (itens[i].estado !== 'esperando' && itens[i].estado !== 'preparando') itens.splice(i, 1);
  }
  avisar();
  return estado();
}

async function processar() {
  if (rodando) return;
  rodando = true;
  avisar();

  try {
    for (;;) {
      const item = itens.find((i) => i.estado === 'esperando');
      if (!item || cancelado) break;
      item.estado = 'preparando';
      item.erro = null;
      avisar();
      try {
        // `register` é o ffprobe: rápido, mas é ele que descobre quantas faixas
        // de áudio existem — sem isso não há o que separar.
        const { sourceId } = await ingest.register(item.caminho);
        item.sourceId = sourceId;
        item.etapa = item.comVideo ? 'revisão' : 'áudio';
        avisar();
        const ctl = ingest.start(sourceId, { comVideo: item.comVideo });
        // `ctl.pronto` não rejeita — o resultado é que diz se deu certo.
        const r = await ctl.pronto;
        if (r && r.ok === false) { item.estado = 'erro'; item.erro = r.erro; }
        else if (item.transcrever && !cancelado) {
          // Depois do ingest, nunca antes: a transcrição lê o .m4a de cada
          // faixa, e é o ingest que separa as faixas.
          item.etapa = 'transcrição';
          avisar();
          try {
            await transcricao.iniciar(sourceId, { idioma: 'pt' }).pronto;
            item.estado = cancelado ? 'cancelado' : 'pronto';
          } catch (e) {
            // Nada pendente pra transcrever não é erro: é um arquivo que já
            // estava pronto. Falha de verdade vira erro.
            const msg = String(e?.message || e);
            if (/nenhuma faixa/.test(msg)) item.estado = 'pronto';
            else { item.estado = 'erro'; item.erro = msg; }
          }
        } else item.estado = cancelado ? 'cancelado' : 'pronto';
        item.etapa = null;
      } catch (e) {
        item.estado = 'erro';
        item.erro = String(e?.message || e);
      }
      avisar();
    }
  } finally {
    rodando = false;
    avisar();
  }
}

/**
 * O que a fila vai custar em disco, com as taxas medidas do cache de verdade.
 * Serve pra mostrar o preço ANTES de começar, não depois de encher o HD.
 */
export function estimativa(caminhos, { comVideo = false, porHora = {}, porByte = {} } = {}) {
  let segundos = 0;
  let bytesOriginais = 0;   // dos que NÃO têm duração conhecida
  let comDuracao = 0;
  let semNada = 0;

  for (const bruto of caminhos) {
    const m = db.getMidiaPorCaminho(path.resolve(String(bruto)));
    // A duração é a régua melhor, mas só existe pra quem já passou pelo
    // ffprobe. O tamanho do arquivo a biblioteca sabe de todo mundo, então é
    // ele que evita mostrar "0 MB" pra uma fila de trinta gravações.
    if (m?.duracao) { segundos += m.duracao; comDuracao++; }
    else if (m?.tamanho) bytesOriginais += m.tamanho;
    else semNada++;
  }

  const h = segundos / 3600;
  const tipos = comVideo
    ? ['audio', 'picos', 'proxies', 'miniaturas']
    : ['audio', 'picos'];
  const PADRAO_HORA = { audio: 95e6, picos: 2.5e6, proxies: 1.55e9, miniaturas: 2.5e6 };
  const PADRAO_BYTE = { audio: 0.006, picos: 0.0002, proxies: 0.09, miniaturas: 0.0002 };

  let bytes = 0;
  for (const t of tipos) {
    bytes += h * (porHora[t] ?? PADRAO_HORA[t]);
    bytes += bytesOriginais * (porByte[t] ?? PADRAO_BYTE[t]);
  }

  return {
    horas: h,
    total: caminhos.length,
    comDuracao,
    porTamanho: caminhos.length - comDuracao - semNada,
    desconhecidos: semNada,
    bytes: Math.round(bytes),
  };
}

/**
 * O que a transcricao custa: tempo de GPU, nao disco.
 *
 * O texto em si e irrisorio (103 mil caracteres pro acervo inteiro). O que
 * pesa e a maquina ocupada, e e isso que precisa aparecer antes de alguem
 * enfileirar 200 arquivos.
 */
export function custoDaTranscricao(caminhos) {
  // Medido nesta maquina: faster-whisper large-v3 na GPU, ~26x tempo real.
  const VELOCIDADE = 26;
  // Cada faixa sobe um processo Python que carrega o modelo do zero: 5,3 s
  // medidos, por faixa. Deixar isso de fora fazia o dialogo prometer 34 s
  // pra um arquivo que levava 50 — e numero que nao bate e numero que mente.
  const CARGA_POR_FAIXA = 5.3;
  let segundos = 0;
  let faixas = 0;
  let conhecidos = 0;
  for (const bruto of caminhos) {
    const m = db.getMidiaPorCaminho(path.resolve(String(bruto)));
    if (m?.duracao) {
      const n = m.faixas_audio || 1;
      segundos += m.duracao * n;
      faixas += n;
      conhecidos++;
    }
  }
  return {
    horasDeAudio: segundos / 3600,
    segundosDeGpu: Math.round(segundos / VELOCIDADE + faixas * CARGA_POR_FAIXA),
    conhecidos,
    total: caminhos.length,
  };
}
