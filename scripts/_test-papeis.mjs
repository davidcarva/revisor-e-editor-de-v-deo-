// Teste do vocabulário do roteiro: papel da marcação e vínculo problema → solução.
//
// Roda num banco descartável. O que se garante aqui é a regra que faz apertar
// uma tecla bastar: a solução acha sozinha o problema que estava em aberto, e
// uma tentativa que não deu certo não fecha nada.
//
//   node scripts/_test-papeis.mjs
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as db from '../server/db.mjs';

const RAIZ = path.join(os.tmpdir(), `revisor-papeis-${Date.now()}`);
await fsp.mkdir(RAIZ, { recursive: true });
db.open(path.join(RAIZ, 'teste.revdb'));

let falhas = 0;
const ok = (c, m) => { if (!c) falhas++; console.log(`${c ? '  ok  ' : ' FALHA'} ${m}`); };

const src = db.upsertSource({
  path: path.join(RAIZ, 'partida.mp4'), name: 'partida.mp4',
  duration_s: 600, fps: 60, width: 1920, height: 1080,
  start_timecode: '00:00:00:00', size_bytes: 1000, probe_json: '{}',
});
const marcar = (t, kind, text) => db.addMarker({ source_id: src, t_in: t, kind, text });

console.log('\na cor vem do papel:');
const meta = marcar(5, 'meta', 'ganhar sem passar do meio');
ok(meta.kind === 'meta' && meta.color === 'azul', `meta é ${meta.color}`);
const p1 = marcar(60, 'problema', 'tomou gol de contra-ataque');
ok(p1.color === 'vermelho', `problema é ${p1.color}`);

console.log('\na solução se liga sozinha ao problema aberto:');
const s1 = marcar(120, 'solucao', 'recuou o meio-campo');
ok(s1.pai_id === p1.id, `solução aponta pro problema #${p1.id}`);
ok(s1.color === 'verde', `solução é ${s1.color}`);

console.log('\nproblema já resolvido não recebe mais solução:');
const p2 = marcar(200, 'problema', 'ficou sem opção de passe');
const s2 = marcar(260, 'solucao', 'trocou de posição');
ok(s2.pai_id === p2.id, `a segunda solução foi pro problema #${p2.id}, não pro #${p1.id}`);

console.log('\ntentativa NÃO fecha o problema:');
const p3 = marcar(300, 'problema', 'marcação alta não funcionou');
const t1 = marcar(320, 'tentativa', 'tentou o drible');
ok(t1.pai_id === p3.id, 'tentativa aponta pro problema');
ok(t1.color === 'ambar', `tentativa é ${t1.color}`);
const t2 = marcar(350, 'tentativa', 'tentou o lançamento');
ok(t2.pai_id === p3.id, 'a segunda tentativa vai pro MESMO problema — ele continua aberto');
const s3 = marcar(400, 'solucao', 'voltou a marcar no meio');
ok(s3.pai_id === p3.id, 'só a solução fecha');

const s4 = marcar(450, 'solucao', 'solta, sem problema aberto');
ok(s4.pai_id === null, 'sem problema aberto, a solução fica sem pai em vez de inventar um');

console.log('\ncontexto e marcação solta não se ligam a nada:');
const c1 = marcar(500, 'contexto', 'explicou a formação');
ok(c1.pai_id === null && c1.color === 'roxo', `contexto é ${c1.color}, sem pai`);
const l1 = marcar(520, 'log', 'nota qualquer');
ok(l1.pai_id === null && l1.color === 'amarelo', 'marcação solta segue amarela');

console.log('\numa marcação anterior a um problema não se liga a ele:');
const s5 = db.addMarker({ source_id: src, t_in: 30, kind: 'solucao', text: 'antes de tudo' });
ok(s5.pai_id === null, 'solução no segundo 30 não pega o problema do segundo 60');

console.log('\no roteiro que sai disso:');
const todos = db.listMarkers(src);
const mm = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.round(s % 60)).padStart(2, '0')}`;
for (const m of todos.filter((x) => !x.pai_id)) {
  console.log(`  ${mm(m.t_in)}  ${db.PAPEIS[m.kind].rotulo.toUpperCase().padEnd(9)} ${m.text}`);
  for (const f of todos.filter((x) => x.pai_id === m.id)) {
    console.log(`         └ ${mm(f.t_in)}  ${db.PAPEIS[f.kind].rotulo.toLowerCase().padEnd(9)} ${f.text}`);
  }
}
ok(todos.filter((m) => m.pai_id).length === 5, `${todos.filter((m) => m.pai_id).length} marcações penduradas num problema`);

db.fechar();
await fsp.rm(RAIZ, { recursive: true, force: true });
console.log(`\n${falhas === 0 ? 'tudo certo' : `${falhas} falha(s)`}`);
process.exitCode = falhas ? 1 : 0;
