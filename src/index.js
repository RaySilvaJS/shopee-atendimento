import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import {
  initStorage, ROOT, getLeads, getAgendamentos, updateAgendamentoStatus
} from './storage.js';
import { Flow } from './fluxo.js';
import { startWhatsApp } from './bot.js';
import { buildConnectedSystemMessage } from './system-info.js';

const configPath = path.join(ROOT, 'config.json');
const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
await initStorage();

process.on('unhandledRejection', reason => {
  const stack = String(reason?.stack || '');
  const isBaileysInternal =
    reason?.isBoom ||
    stack.includes('@whiskeysockets/baileys') ||
    stack.includes('libsignal');
  if (isBaileysInternal) {
    console.warn('⚠️ Erro interno não fatal do WhatsApp/Baileys (bot mantido online):', reason?.message || reason);
    return;
  }
  console.error('❌ Erro não tratado:', reason);
});

let startupNoticeSent = false;
let activeSocket = null;
let isSocketOpen = false;
let checkingReminders = false;

function extractInviteCode(value) {
  const match = String(value ?? '').trim().match(/chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]+)/i);
  return match ? match[1] : null;
}

function todayInZone(timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

async function saveConfig() {
  const tempPath = `${configPath}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  await fs.rename(tempPath, configPath);
}

async function resolveInternalGroup(socket) {
  const raw = config.grupoInternoJid?.trim() || '';
  if (!raw) {
    console.warn('\n⚠️ grupoInternoJid não configurado em config.json. Cole o link do grupo (https://chat.whatsapp.com/...) ou o ID (@g.us).\n');
    return null;
  }

  let participating = null;
  try {
    participating = await socket.groupFetchAllParticipating();
  } catch {
    participating = null;
  }

  if (raw.endsWith('@g.us')) {
    const group = participating?.[raw];
    if (participating && !group) {
      console.warn(`⚠️ O bot não parece estar participando do grupo ${raw}. Verifique se o número foi adicionado ao grupo.`);
    }
    return { jid: raw, subject: group?.subject || '' };
  }

  const inviteCode = extractInviteCode(raw);
  if (!inviteCode) {
    console.warn('⚠️ grupoInternoJid inválido. Informe um link de convite (https://chat.whatsapp.com/...) ou um ID terminado em @g.us.');
    return null;
  }

  console.log('🔎 Verificando ID do grupo interno a partir do link...');
  let groupJid = '';
  let groupSubject = '';

  try {
    const info = await socket.groupGetInviteInfo(inviteCode);
    groupJid = info?.id || '';
    groupSubject = info?.subject || '';
  } catch (error) {
    console.warn('Não foi possível consultar metadados pelo link; tentando entrar pelo convite...', error.message);
  }

  if (!groupJid) {
    try {
      const acceptedJid = await socket.groupAcceptInvite(inviteCode);
      if (acceptedJid) groupJid = acceptedJid;
    } catch (error) {
      console.error('❌ Não foi possível validar/entrar pelo link do grupo interno:', error.message);
      return null;
    }
  }

  if (!groupJid || !groupJid.endsWith('@g.us')) {
    console.error('❌ O link informado não retornou um ID de grupo válido (@g.us).');
    return null;
  }

  const alreadyMember = Boolean(participating?.[groupJid]);
  if (!alreadyMember) {
    try {
      await socket.groupAcceptInvite(inviteCode);
      console.log(`✅ Bot entrou no grupo${groupSubject ? ` "${groupSubject}"` : ''} pelo link de convite.`);
    } catch (error) {
      console.warn(`⚠️ ID do grupo encontrado (${groupJid}), mas não foi possível entrar automaticamente (${error.message}). Se o grupo exigir aprovação ou o bot ainda não estiver nele, adicione o número manualmente.`);
    }
  }

  config.grupoInternoJid = groupJid;
  await saveConfig();
  console.log(`💾 Grupo interno salvo em config.json: ${groupSubject ? `"${groupSubject}" — ` : ''}${groupJid}`);

  return { jid: groupJid, subject: groupSubject };
}

async function handleConnected(socket) {
  activeSocket = socket;
  isSocketOpen = true;
  const groupInfo = await resolveInternalGroup(socket);
  if (!groupInfo?.jid || startupNoticeSent) return;

  try {
    const [leads, bookings] = await Promise.all([getLeads(), getAgendamentos()]);
    const pendingBookingsCount = bookings.filter(x => x.status === 'agendado').length;
    const botNumber = socket.user?.id ? socket.user.id.split(':')[0].split('@')[0] : '';

    const message = await buildConnectedSystemMessage({
      config,
      rootDir: ROOT,
      botNumber,
      groupName: groupInfo.subject,
      groupJid: groupInfo.jid,
      leadsCount: leads.length,
      pendingBookingsCount
    });

    await socket.sendMessage(groupInfo.jid, { text: message });
    startupNoticeSent = true;
    console.log('📨 Mensagem de conectado com informações do PC enviada ao grupo interno.');
  } catch (error) {
    console.error('Não foi possível enviar a mensagem de conectado ao grupo interno:', error.message);
  }
}

const flow = new Flow(config, async (socket, text) => {
  const group = config.grupoInternoJid?.trim();
  if (!group) {
    console.warn('\n⚠️ grupoInternoJid não configurado. Aviso não enviado ao grupo. Cole o link do grupo em config.json ou use !grupos no privado.\n');
    return false;
  }
  if (!group.endsWith('@g.us')) {
    console.warn('grupoInternoJid ainda não foi resolvido para um ID @g.us.');
    return false;
  }
  try { await socket.sendMessage(group, { text }); console.log('📨 Aviso enviado ao grupo interno.'); return true; }
  catch (error) { console.error('Não foi possível avisar o grupo:', error.message); return false; }
});

const adminAllowed = (jid, phoneJid = '') => {
  const admins = (config.administradores || []).map(x => String(x).replace(/\D/g, ''));
  return [jid, phoneJid].some(id => id && admins.includes(id.split('@')[0].split(':')[0].replace(/\D/g, '')));
};
async function handleMessage(socket, jid, text, pushName, phoneJid = '', metadata = {}) {
  const command = text.trim();
  const normalizedCommand = command.toLowerCase();
  if (adminAllowed(jid, phoneJid) && ['!agenda', '!hoje'].includes(normalizedCommand)) {
    const date = todayInZone(config.fusoHorario);
    const bookings = (await getAgendamentos())
      .filter(item => item.data === date && item.status === 'agendado')
      .sort((a, b) => a.horario.localeCompare(b.horario));
    const lines = bookings.map((item, index) => {
      const phone = item.jid?.replace('@s.whatsapp.net', '').replace('@lid', '') || '';
      return `${index + 1}. ${item.horario} — ${item.nome || 'Sem nome'}${phone ? ` (${phone})` : ''}`;
    });
    const day = date.split('-').reverse().join('/');
    await socket.sendMessage(jid, { text: lines.length ? `📅 *Ligações de hoje (${day})*\n\n${lines.join('\n')}` : `Não há ligações agendadas para hoje (${day}).` });
    return;
  }
  const bookingAction = normalizedCommand.match(/^!(concluir|cancelar)\s+(\d+)$/);
  if (adminAllowed(jid, phoneJid) && bookingAction) {
    const date = todayInZone(config.fusoHorario);
    const bookings = (await getAgendamentos())
      .filter(item => item.data === date && item.status === 'agendado')
      .sort((a, b) => a.horario.localeCompare(b.horario));
    const number = Number(bookingAction[2]);
    const booking = bookings[number - 1];
    if (!booking) {
      await socket.sendMessage(jid, { text: 'Número de agendamento inválido. Consulte !agenda para ver os números disponíveis.' });
      return;
    }
    const status = bookingAction[1] === 'concluir' ? 'concluido' : 'cancelado';
    await updateAgendamentoStatus(booking.id, status);
    const action = status === 'concluido' ? 'concluído' : 'cancelado';
    await socket.sendMessage(jid, { text: `Agendamento ${number} (${booking.nome || 'Sem nome'}, ${booking.horario}) ${action}.` });
    return;
  }
  if (adminAllowed(jid, phoneJid) && normalizedCommand === '!funil') {
    const [leads, bookings] = await Promise.all([getLeads(), getAgendamentos()]);
    const stages = new Map();
    for (const lead of leads) stages.set(lead.etapa || 'sem_etapa', (stages.get(lead.etapa || 'sem_etapa') || 0) + 1);
    const stageLines = [...stages.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([stage, count]) => `• ${stage}: ${count}`);
    const activeBookings = bookings.filter(item => item.status === 'agendado').length;
    const message = [
      '📊 *FUNIL DE ATENDIMENTO*',
      `Leads registrados: ${leads.length}`,
      `CNPJ/MEI informado: ${leads.filter(lead => lead.cnpjAtivo).length}`,
      `Faturamento informado: ${leads.filter(lead => lead.faturamento).length}`,
      `Localidade informada: ${leads.filter(lead => lead.localidadeLoja).length}`,
      `Ramo informado: ${leads.filter(lead => lead.ramoLoja).length}`,
      `PDF enviado: ${leads.filter(lead => lead.propostaEnviadaEm).length}`,
      `PDF lido (confirmação do WhatsApp): ${leads.filter(lead => lead.propostaLidaEm).length}`,
      `Agendamentos ativos: ${activeBookings}`,
      `\nLeads por etapa:\n${stageLines.length ? stageLines.join('\n') : '• Nenhum lead'}`
    ].join('\n');
    await socket.sendMessage(jid, { text: message });
    return;
  }
  if (text.trim() === '!grupos' && adminAllowed(jid, phoneJid)) {
    const groups = await socket.groupFetchAllParticipating();
    const lines = Object.values(groups).map(g => `• ${g.subject}\n  ID: ${g.id}`);
    await socket.sendMessage(jid, { text: lines.length ? `Grupos disponíveis:\n\n${lines.join('\n\n')}` : 'Nenhum grupo encontrado.' });
    return;
  }
  if (text.trim() === '!status' && adminAllowed(jid, phoneJid)) {
    const [leads, bookings] = await Promise.all([getLeads(), getAgendamentos()]);
    const pending = bookings.filter(x => x.status === 'agendado').length;
    await socket.sendMessage(jid, { text: `📊 *STATUS DO BOT*\nLeads registrados: ${leads.length}\nAgendamentos ativos: ${pending}\nGrupo configurado: ${config.grupoInternoJid || 'Não configurado'}` });
    return;
  }
  await flow.handle(socket, jid, text, pushName, phoneJid, metadata);
}

console.log('============================================');
console.log(' SHOPEE ATENDIMENTO LOCAL');
console.log(' Armazenamento: JSON | WhatsApp: Baileys');
console.log('============================================');
console.log('Comandos administrativos: !grupos, !status, !agenda, !hoje, !concluir N, !cancelar N e !funil.');
console.log('Configure o link ou ID do grupo interno em config.json (grupoInternoJid).');

await startWhatsApp(
  config,
  handleMessage,
  handleConnected,
  () => {
    isSocketOpen = false;
  },
  async (_socket, jid, text) => {
    if (text.trim().toLowerCase() === '!retomar') {
      await flow.resumeAfterHuman(jid);
      return;
    }
    await flow.pauseForHuman(jid);
  },
  jid => flow.recordProposalRead(jid)
);

setInterval(async () => {
  if (!isSocketOpen || !activeSocket || checkingReminders) return;
  checkingReminders = true;
  try {
    await flow.processInactivityReminders(activeSocket);
    await flow.processUpcomingBookingReminders(activeSocket);
  } catch (error) {
    console.error('Erro ao processar lembretes:', error.message);
  } finally {
    checkingReminders = false;
  }
}, 30_000);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on('line', async line => {
  const cmd = line.trim().toLowerCase();
  if (cmd === 'sair') { console.log('Encerrando.'); process.exit(0); }
  if (cmd === 'ajuda') console.log('Comandos: ajuda | sair. Para listar grupos, envie !grupos pelo WhatsApp de um administrador cadastrado.');
});
