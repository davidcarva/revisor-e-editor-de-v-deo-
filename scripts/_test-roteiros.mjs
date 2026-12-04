// Teste do roteirista e da origem das marcações, num banco descartável.
//
//   node scripts/_test-roteiros.mjs
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as db from '../server/db.mjs';

const RAIZ = path.join(os.tmpdir(), `revisor-roteiros-${Date.now()}`);
await fsp.mkdir(RAIZ, { recursive: true });
db.open(path.join(RAIZ, 'teste.revdb'));

let falhas = 0;
const ok = (c, m) => { if (!c) falhas++; console.log(`${c ? '  ok  ' : ' FALHA'} ${m}`); };
const fonte = (nome) => db.upsertSource({
  path: path.join(RAIZ, nome), name: nome, duration_s: 600, fps: 60, width: 1920, height: 1080,
  start_timecode: '00:00:00:00', size_bytes: 1000, probe_json: '{}',
});
const a = fonte('partida-a.mp4');
const b = fonte('partida-b.mp4');

console.log('\norigem das marcações:');
const mManual = db.addMarker({ source_id: a, t_in: 10, kind: 'problema', text: 'meu' });
ok(mManual.origem === 'manual', 'sem dizer nada, a marcação é manual');
const mTransc = db.addMarker({ source_id: a, t_in: 20, kind: 'problema', text: 'da fala', origem: 'transcricao' });
ok(mTransc.origem === 'transcricao', 'marcação vinda da transcrição guarda a origem');
const qualquer = db.addMarker({ source_id: a, t_in: 21, kind: 'log', origem: 'inventada' });
ok(qualquer.origem === 'manual', 'origem desconhecida vira manual, não é aceita como veio');

console.log('\no vínculo não cruza origens:');
const sManual = db.addMarker({ source_id: a, t_in: 30, kind: 'solucao', text: 'resolvi' });
ok(sManual.pai_id === mManual.id,
  `a solução MANUAL foi pro problema manual (#${mManual.id}), não pro da transcrição (#${mTransc.id}), que é mais recente`);
const sTransc = db.addMarker({ source_id: a, t_in: 31, kind: 'solucao', origem: 'transcricao' });
ok(sTransc.pai_id === mTransc.id, 'a solução da transcrição foi pro problema da transcrição');

console.log('\nroteiro:');
const r = db.criarRoteiro({ titulo: 'Rematch — episódio 3', fontes: [a] });
ok(r.titulo === 'Rematch — episódio 3' && r.fontes.length === 1, 'cria com título e um vídeo ligado');
ok(Array.isArray(r.blocos) && r.blocos.length === 0, 'começa sem blocos');

db.ligarFonteAoRoteiro(r.id, b);
db.ligarFonteAoRoteiro(r.id, b);
ok(db.getRoteiro(r.id).fontes.length === 2, 'ligar o mesmo vídeo duas vezes não duplica');

const blocos = [
  { id: 'x1', tipo: 'texto', texto: 'Abertura: a meta era ganhar sem passar do meio.' },
  { id: 'x2', tipo: 'trecho', source_id: a, t_in: 10, t_out: 14, papel: 'problema', texto: 'meu' },
];
const salvo = db.salvarRoteiro(r.id, { blocos });
ok(salvo.blocos.length === 2 && salvo.blocos[1].source_id === a, 'salva e devolve os blocos como vieram');
ok(salvo.titulo === 'Rematch — episódio 3', 'salvar só os blocos não apaga o título');

const lista = db.listarRoteiros();
ok(lista.length === 1 && lista[0].videos === 2 && lista[0].blocos === 2,
  `a lista resume: ${lista[0].videos} vídeos, ${lista[0].blocos} blocos`);
ok(db.roteirosDaFonte(b).length === 1, 'o vídeo B sabe que está num roteiro');

db.desligarFonteDoRoteiro(r.id, b);
ok(db.getRoteiro(r.id).fontes.length === 1, 'desligar um vídeo tira só ele');
ok(db.getRoteiro(r.id).blocos.length === 2, 'desligar o vídeo não apaga o que já foi escrito');

db.apagarRoteiro(r.id);
ok(db.getRoteiro(r.id) === null, 'apagar o roteiro apaga');
ok(db.roteirosDaFonte(a).length === 0, 'e o vínculo com os vídeos vai junto');
ok(db.listMarkers(a).length === 5, 'apagar o roteiro NÃO apaga as marcações dos vídeos');

db.fechar();
await fsp.rm(RAIZ, { recursive: true, force: true });
console.log(`\n${falhas === 0 ? 'tudo certo' : `${falhas} falha(s)`}`);
process.exitCode = falhas ? 1 : 0;
