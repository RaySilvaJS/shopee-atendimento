import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
export const files = {
  leads: path.join(DATA, 'leads.json'),
  leadsCsv: path.join(DATA, 'leads.csv'),
  atendimentos: path.join(DATA, 'atendimentos.json'),
  agendamentos: path.join(DATA, 'agendamentos.json')
};

const locks = new Map();
function runSerialized(key, work) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(work, work);
  const queued = next.finally(() => {
    if (locks.get(key) === queued) locks.delete(key);
  });
  locks.set(key, queued);
  return queued;
}

async function ensureFile(file, fallback) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  try { await fs.access(file); } catch { await fs.writeFile(file, JSON.stringify(fallback, null, 2), 'utf8'); }
}

export async function initStorage() {
  await ensureFile(files.leads, []);
  await ensureFile(files.atendimentos, {});
  await ensureFile(files.agendamentos, []);
  await writeLeadsCsv(await readJson(files.leads, []));
}

async function readJson(file, fallback) {
  await ensureFile(file, fallback);
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) {
    const backup = `${file}.corrompido-${Date.now()}.bak`;
    await fs.copyFile(file, backup).catch(() => {});
    await fs.writeFile(file, JSON.stringify(fallback, null, 2), 'utf8');
    console.error(`Arquivo JSON inválido. Backup criado: ${backup}`, error.message);
    return fallback;
  }
}

async function writeJson(file, data) {
  const temp = `${file}.tmp`;
  await fs.writeFile(temp, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(temp, file);
}

function csvCell(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ');
  if (/[;"\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

async function writeLeadsCsv(leads) {
  const headers = [
    'nome',
    'telefone',
    'jid',
    'etapa',
    'cnpjAtivo',
    'localidadeLoja',
    'ramoLoja',
    'faturamento',
    'preferenciaContato',
    'dataAgendamento',
    'horarioAgendado',
    'propostaEnviadaEm',
    'propostaMessageId',
    'propostaLidaEm',
    'pausadoPorAtendente',
    'concluido',
    'criadoEm',
    'atualizadoEm'
  ];
  const rows = [
    headers.join(';'),
    ...leads.map(lead => headers.map(key => csvCell(lead[key])).join(';'))
  ];
  const temp = `${files.leadsCsv}.tmp`;
  await fs.writeFile(temp, `\uFEFF${rows.join('\r\n')}\r\n`, 'utf8');
  await fs.rename(temp, files.leadsCsv);
}

export const getLeads = () => readJson(files.leads, []);
export const getAtendimentos = () => readJson(files.atendimentos, {});
export const getAgendamentos = () => readJson(files.agendamentos, []);

export function saveAtendimentos(data) {
  return runSerialized('atendimentos', () => writeJson(files.atendimentos, data));
}

export function updateAtendimento(jid, updater) {
  return runSerialized('atendimentos', async () => {
    const all = await readJson(files.atendimentos, {});
    const current = all[jid] ?? null;
    const updated = await updater(current);
    if (updated === undefined) return current;
    if (updated === null) delete all[jid];
    else all[jid] = updated;
    await writeJson(files.atendimentos, all);
    return updated;
  });
}

export function upsertLead(lead) {
  return runSerialized('leads', async () => {
    const leads = await readJson(files.leads, []);
    const index = leads.findIndex(item => item.jid === lead.jid);
    if (index >= 0) leads[index] = { ...leads[index], ...lead, atualizadoEm: new Date().toISOString() };
    else leads.push({ ...lead, criadoEm: new Date().toISOString() });
    await writeJson(files.leads, leads);
    await writeLeadsCsv(leads);
  });
}

export function addAgendamento(item) {
  return runSerialized('agendamentos', async () => {
    const agendamentos = await readJson(files.agendamentos, []);
    agendamentos.push(item);
    await writeJson(files.agendamentos, agendamentos);
  });
}

export function reserveAgendamento(item) {
  return runSerialized('agendamentos', async () => {
    const agendamentos = await readJson(files.agendamentos, []);
    const alreadyBooked = agendamentos.some(existing =>
      existing.data === item.data && existing.horario === item.horario && existing.status === 'agendado'
    );
    if (alreadyBooked) return false;
    agendamentos.push(item);
    await writeJson(files.agendamentos, agendamentos);
    return true;
  });
}

export function updateAgendamento(id, patchOrUpdater) {
  return runSerialized('agendamentos', async () => {
    const items = await readJson(files.agendamentos, []);
    const index = items.findIndex(x => x.id === id);
    if (index < 0) return false;
    const next = typeof patchOrUpdater === 'function'
      ? patchOrUpdater(items[index])
      : { ...items[index], ...patchOrUpdater };
    items[index] = { ...next, atualizadoEm: new Date().toISOString() };
    await writeJson(files.agendamentos, items);
    return true;
  });
}

export function updateAgendamentoStatus(id, status) {
  return updateAgendamento(id, { status });
}

export function markAgendamentoReminder(id, timestamp) {
  return runSerialized('agendamentos', async () => {
    const items = await readJson(files.agendamentos, []);
    const booking = items.find(item => item.id === id);
    if (!booking || booking.status !== 'agendado' || booking.lembreteLigacaoEnviadoEm) return false;
    booking.lembreteLigacaoEnviadoEm = timestamp;
    await writeJson(files.agendamentos, items);
    return true;
  });
}
