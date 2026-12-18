import makeWASocket, {
  DisconnectReason, WAMessageStatus, fetchLatestBaileysVersion, useMultiFileAuthState
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import P from 'pino';
import qrcode from 'qrcode-terminal';
import fs from 'node:fs';
import path from 'node:path';
import { getLeads, ROOT } from './storage.js';

const logger = P({ level: 'silent' });
const isGroup = jid => jid?.endsWith('@g.us');
const unwrapMessage = message => {
  let m = message?.message;
  while (
    m?.ephemeralMessage?.message ||
    m?.viewOnceMessage?.message ||
    m?.viewOnceMessageV2?.message ||
    m?.documentWithCaptionMessage?.message
  ) {
    m =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.documentWithCaptionMessage?.message;
  }
  return m;
};
const getText = message => {
  const m = unwrapMessage(message);
  return m?.conversation || m?.extendedTextMessage?.text || m?.imageMessage?.caption ||
    m?.videoMessage?.caption || m?.documentMessage?.caption || m?.buttonsResponseMessage?.selectedButtonId ||
    m?.listResponseMessage?.singleSelectReply?.selectedRowId || m?.templateButtonReplyMessage?.selectedId || '';
};
const unsupportedTypes = [
  'audioMessage', 'imageMessage', 'stickerMessage', 'videoMessage', 'documentMessage',
  'locationMessage', 'liveLocationMessage', 'contactMessage', 'contactsArrayMessage'
];
const isUnsupportedMessage = message => {
  const content = unwrapMessage(message);
  return unsupportedTypes.some(type => content?.[type]);
};

function createRetryCache() {
  const store = new Map();
  return {
    get: key => store.get(key),
    set: (key, value) => {
      if (store.size > 1000) store.clear();
      store.set(key, value);
    },
    del: key => store.delete(key),
    flushAll: () => store.clear()
  };
}

const msgRetryCounterCache = createRetryCache();

export async function startWhatsApp(config, onText, onOpen, onClose, onManualMessage, onProposalRead) {
  const authDir = path.join(ROOT, 'auth');
  fs.mkdirSync(authDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch (error) {
    console.warn('Não foi possível obter a versão mais recente do WhatsApp Web; usando padrão do Baileys:', error.message);
  }
  let reconnecting = false;

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    browser: ['Shopee Atendimento Local', 'Chrome', '1.0.0'],
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    shouldIgnoreJid: jid => !jid || jid === 'status@broadcast' || jid.endsWith('@newsletter'),
    msgRetryCounterCache
  });
  const botMessageIds = new Set();
  const proposalMessageIds = new Map();
  for (const lead of await getLeads()) {
    if (lead.propostaMessageId && lead.jid) proposalMessageIds.set(lead.propostaMessageId, lead.jid);
  }
  const sendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, content, options) => {
    const result = await sendMessage(jid, content, options);
    const id = result?.key?.id;
    if (id) {
      botMessageIds.add(id);
      if (content?.document && content?.mimetype === 'application/pdf') {
        proposalMessageIds.set(id, jid);
      }
      if (botMessageIds.size > 2000) botMessageIds.delete(botMessageIds.values().next().value);
      if (proposalMessageIds.size > 1000) proposalMessageIds.delete(proposalMessageIds.keys().next().value);
    }
    return result;
  };

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('messages.update', updates => {
    for (const { key, update } of updates) {
      if (update?.status !== WAMessageStatus.READ || !key?.id) continue;
      const jid = proposalMessageIds.get(key.id);
      if (!jid) continue;
      proposalMessageIds.delete(key.id);
      Promise.resolve(onProposalRead?.(jid)).catch(error => {
        console.error(`Não foi possível registrar a leitura da proposta para ${jid}:`, error);
      });
    }
  });
  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\nEscaneie este QR Code pelo WhatsApp Business:');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      console.log('✅ WhatsApp conectado. Bot pronto para atender.');
      if (onOpen) {
        Promise.resolve(onOpen(sock)).catch(error => {
          console.error('Erro na rotina pós-conexão:', error);
        });
      }
    }
    if (connection === 'close' && !reconnecting) {
      if (onClose) onClose();
      const status = new Boom(lastDisconnect?.error)?.output?.statusCode;
      if (status === DisconnectReason.loggedOut) {
        console.error('Sessão desconectada pelo WhatsApp. Apague a pasta auth e conecte novamente pelo QR Code.');
        return;
      }
      if (status === DisconnectReason.connectionReplaced) {
        console.warn('⚠️ Conexão substituída por outra instância usando a mesma pasta auth (código 440). Encerre esta janela se já houver outra rodando.');
        return;
      }
      reconnecting = true;
      const reasonMsg = lastDisconnect?.error?.message || '';
      console.log(`Conexão encerrada (código ${status ?? 'desconhecido'}${reasonMsg ? `: ${reasonMsg}` : ''}). Tentando reconectar em 3 segundos...`);
      setTimeout(() => {
        reconnecting = false;
        startWhatsApp(config, onText, onOpen, onClose, onManualMessage, onProposalRead).catch(console.error);
      }, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!['notify', 'append'].includes(type)) return;
    for (const message of messages) {
      if (!message.message) continue;
      const jid = message.key.remoteJid;
      if (!jid || isGroup(jid) || jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue;
      if (message.key.fromMe) {
        const timestamp = Number(message.messageTimestamp);
        if (type === 'append' && Number.isFinite(timestamp) && Date.now() / 1000 - timestamp > 120) continue;
        if (botMessageIds.delete(message.key.id)) continue;
        const text = getText(message).trim();
        try { await onManualMessage?.(sock, jid, text); }
        catch (error) { console.error(`Erro ao processar intervenção manual em ${jid}:`, error); }
        continue;
      }
      if (type !== 'notify') continue;
      const text = getText(message).trim();
      const unsupported = !text && isUnsupportedMessage(message);
      if (!text && !unsupported) continue;
      const pushName = message.pushName || '';
      let phoneJid = message.key.remoteJidAlt || '';
      if (!phoneJid && jid.endsWith('@lid')) {
        try { phoneJid = (await sock.signalRepository?.lidMapping?.getPNForLID(jid)) || ''; } catch {}
      }
      try { await onText(sock, jid, text, pushName, phoneJid, { unsupported }); }
      catch (error) { console.error(`Erro ao atender ${jid}:`, error); }
    }
  });

  return sock;
}
