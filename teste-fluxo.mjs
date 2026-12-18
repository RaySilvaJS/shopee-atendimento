import fs from 'node:fs/promises';
import path from 'node:path';
import { Flow } from './src/fluxo.js';
import { getAgendamentos, initStorage, reserveAgendamento, ROOT } from './src/storage.js';

function zonedTimestamp(date, time, timeZone) {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let timestamp = target;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(timestamp));
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    timestamp += target - Date.UTC(
      Number(values.year), Number(values.month) - 1, Number(values.day),
      Number(values.hour), Number(values.minute)
    );
  }
  return timestamp;
}

await initStorage();
const atendimentosFile = path.join(ROOT, 'data', 'atendimentos.json');
const leadsFile = path.join(ROOT, 'data', 'leads.json');
const agendamentosFile = path.join(ROOT, 'data', 'agendamentos.json');
const leadsCsvFile = path.join(ROOT, 'data', 'leads.csv');
const files = [atendimentosFile, leadsFile, agendamentosFile, leadsCsvFile];
const originals = new Map();
for (const file of files) {
  try { originals.set(file, await fs.readFile(file)); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    originals.set(file, null);
  }
}

try {
  // Isola os arquivos durante o teste para não afetar contatos reais.
  await fs.writeFile(atendimentosFile, '{}', 'utf8');
  await fs.writeFile(leadsFile, '[]', 'utf8');
  await fs.writeFile(agendamentosFile, '[]', 'utf8');

  const config = JSON.parse(await fs.readFile(path.join(ROOT, 'config.json'), 'utf8'));
  config.typingDelayMs = 0;
  const sent = [];
  const presence = [];
  const groupNotices = [];
  const sock = {
    sendMessage: async (jid, payload) => { sent.push({ jid, payload }); },
    sendPresenceUpdate: async (status, jid) => { presence.push({ status, jid }); }
  };
  const flow = new Flow(config, async (_sock, text) => { groupNotices.push(text); return true; });
  const jid = '5511999999999@s.whatsapp.net';

  await flow.start(sock, jid, 'Teste');
  await flow.handle(sock, jid, 'Sim', 'Teste');
  await flow.handle(sock, jid, '3', 'Teste');
  await flow.handle(sock, jid, 'Centro, São Paulo', 'Teste');
  await flow.handle(sock, jid, 'Mercado', 'Teste');
  if (!presence.some(update => update.status === 'composing') || !presence.some(update => update.status === 'paused')) {
    throw new Error('O fluxo de proposta não sinalizou digitando/pausado.');
  }
  await flow.handle(sock, jid, '2', 'Teste');
  let state = await flow.getState(jid);
  if (!['dia', 'faixa'].includes(state?.etapa)) throw new Error(`Etapa de agendamento inesperada: ${state?.etapa}`);
  if (state.etapa === 'dia') {
    await flow.handle(sock, jid, state.opcoesDia['2'] ? '2' : '1', 'Teste');
  }
  await flow.handle(sock, jid, '1', 'Teste');

  state = await flow.getState(jid);
  if (!state || state.etapa !== 'horario') throw new Error(`Etapa inesperada: ${state?.etapa}`);
  if (!state.horariosDisponiveis.includes('14:00')) throw new Error('Horário de teste indisponível.');

  // Testa lembrete de inatividade (antes de 10 min não envia; após 11 min envia 1 vez; depois não repete)
  const beforeCount = await flow.processInactivityReminders(sock, Date.now() + 5 * 60_000);
  if (beforeCount !== 0) throw new Error(`Não deveria enviar antes dos 10 minutos: ${beforeCount}`);

  const sentCount = await flow.processInactivityReminders(sock, Date.now() + 11 * 60_000);
  if (sentCount !== 1) throw new Error(`Deveria enviar exatamente 1 lembrete na etapa horario: ${sentCount}`);

  const repeatCount = await flow.processInactivityReminders(sock, Date.now() + 25 * 60_000);
  if (repeatCount !== 0) throw new Error(`Não deveria repetir o lembrete na mesma etapa: ${repeatCount}`);

  for (const stage of ['cnpj', 'faturamento', 'localidade', 'ramo', 'contato', 'dia', 'faixa']) {
    const msg = await flow.buildReminderMessage({ ...state, etapa: stage });
    if (!msg) throw new Error(`Lembrete vazio para etapa: ${stage}`);
  }

  const beforeUnsupported = sent.length;
  await flow.handle(sock, jid, '', 'Teste', '', { unsupported: true });
  if (sent.length !== beforeUnsupported + 1) throw new Error('Mensagem sem texto não recebeu orientação.');

  await flow.pauseForHuman(jid);
  const beforePausedReply = sent.length;
  await flow.handle(sock, jid, 'sim', 'Teste');
  if (sent.length !== beforePausedReply) throw new Error('O bot respondeu enquanto estava pausado.');
  await flow.resumeAfterHuman(jid);

  await flow.handle(sock, jid, '14h', 'Teste');
  state = await flow.getState(jid);
  if (state.etapa !== 'agendado' || state.horarioAgendado !== '14:00') {
    throw new Error(`Não aceitou o horário flexível: ${state.etapa} / ${state.horarioAgendado}`);
  }

  const booking = (await getAgendamentos())[0];
  const concurrentReservations = await Promise.all([
    reserveAgendamento({ id: 'concurrent-a', data: booking.data, horario: '14:30', status: 'agendado' }),
    reserveAgendamento({ id: 'concurrent-b', data: booking.data, horario: '14:30', status: 'agendado' })
  ]);
  if (concurrentReservations.filter(Boolean).length !== 1) throw new Error('A reserva concorrente não impediu duplicidade.');

  const reminderAt = zonedTimestamp(booking.data, booking.horario, config.fusoHorario) - 12 * 60_000;
  const upcomingCount = await flow.processUpcomingBookingReminders(sock, reminderAt);
  if (upcomingCount !== 1 || !groupNotices.some(message => message.includes('Ligação em 12 min'))) {
    throw new Error('O lembrete pré-ligação não foi enviado no intervalo esperado.');
  }
  if (await flow.processUpcomingBookingReminders(sock, reminderAt) !== 0) {
    throw new Error('O lembrete pré-ligação foi enviado mais de uma vez.');
  }

  const csv = await fs.readFile(leadsCsvFile, 'utf8');
  if (!csv.includes('localidadeLoja') || !csv.includes('ramoLoja')) throw new Error('CSV não exportou os campos qualificadores.');
  console.log('Fluxo, horários, pausa humana, lembretes, reservas concorrentes e CSV OK. Mensagens simuladas:', sent.length);
} finally {
  for (const [file, contents] of originals) {
    if (contents === null) await fs.rm(file, { force: true });
    else await fs.writeFile(file, contents);
  }
}
