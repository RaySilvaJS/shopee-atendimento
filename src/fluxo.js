import crypto from 'node:crypto';
import {
  getAtendimentos, updateAtendimento, upsertLead, reserveAgendamento, getAgendamentos,
  markAgendamentoReminder
} from './storage.js';

const norm = value => String(value ?? '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const onlyDigits = value => String(value ?? '').replace(/\D/g, '');

function todayInZone(timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function addDays(date, count) {
  const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + count);
  return d.toISOString().slice(0, 10);
}
function formatDate(date) {
  const [y, m, d] = date.split('-'); return `${d}/${m}/${y}`;
}
function timeNowInZone(timeZone) {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
}
function buildSlots(window, interval) {
  const [sh, sm] = window.inicio.split(':').map(Number);
  const [eh, em] = window.fim.split(':').map(Number);
  const start = sh * 60 + sm, end = eh * 60 + em;
  const slots = [];
  for (let minute = start; minute < end; minute += interval) {
    slots.push(`${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`);
  }
  return slots;
}
function isPast(date, time, config) {
  if (date !== todayInZone(config.fusoHorario)) return false;
  return time <= timeNowInZone(config.fusoHorario);
}
function isSunday(date) {
  return new Date(`${date}T12:00:00Z`).getUTCDay() === 0;
}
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
    const represented = Date.UTC(
      Number(values.year), Number(values.month) - 1, Number(values.day),
      Number(values.hour), Number(values.minute)
    );
    timestamp += target - represented;
  }
  return timestamp;
}

export class Flow {
  constructor(config, notifyGroup) { this.config = config; this.notifyGroup = notifyGroup; }

  async getState(jid) {
    const all = await getAtendimentos();
    return all[jid] ?? null;
  }
  async setState(jid, state) {
    let updated = state;
    await updateAtendimento(jid, prev => {
      updated = { ...state };
      if (prev && prev.etapa !== updated.etapa) {
        updated.lembretesNaEtapa = 0;
        delete updated.ultimoLembreteEm;
      }
      return updated;
    });
    await upsertLead({ jid, ...updated, etapa: updated.etapa });
  }
  async send(sock, jid, text) { await sock.sendMessage(jid, { text }); }
  async sendWithTyping(sock, jid, sendMessage) {
    if (typeof sock.sendPresenceUpdate === 'function') {
      await sock.sendPresenceUpdate('composing', jid);
    }
    const delay = Number(this.config.typingDelayMs ?? 1200);
    if (!Number.isFinite(delay)) throw new TypeError('typingDelayMs precisa ser um número finito.');
    const delayMs = Math.max(0, delay);
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    try {
      return await sendMessage();
    } finally {
      if (typeof sock.sendPresenceUpdate === 'function') {
        await sock.sendPresenceUpdate('paused', jid);
      }
    }
  }

  async pauseForHuman(jid) {
    const state = await this.getState(jid);
    if (!state || state.pausadoPorAtendente) return false;
    state.pausadoPorAtendente = true;
    await this.setState(jid, state);
    console.log(`⏸️ Atendimento automático pausado por intervenção humana: ${state.telefone || jid}`);
    return true;
  }

  async resumeAfterHuman(jid) {
    const state = await this.getState(jid);
    if (!state || !state.pausadoPorAtendente) return false;
    delete state.pausadoPorAtendente;
    state.ultimaInteracao = new Date().toISOString();
    state.lembretesNaEtapa = 0;
    delete state.ultimoLembreteEm;
    await this.setState(jid, state);
    console.log(`▶️ Atendimento automático retomado: ${state.telefone || jid}`);
    return true;
  }

  async recordProposalRead(jid) {
    const state = await this.getState(jid);
    if (!state || state.propostaLidaEm) return;
    state.propostaLidaEm = new Date().toISOString();
    await this.setState(jid, state);
  }

  async openSlotsForDate(date) {
    const bookings = await getAgendamentos();
    const reserved = new Set(
      bookings.filter(item => item.data === date && item.status === 'agendado').map(item => item.horario)
    );
    return this.config.janelas
      .flatMap(window => buildSlots(window, this.config.intervaloMinutos))
      .filter(time => !isPast(date, time, this.config) && !reserved.has(time));
  }

  nextSchedulableDate(date) {
    let candidate = date;
    for (let attempt = 0; attempt < 7; attempt += 1) {
      if (!(this.config.pularDomingo && isSunday(candidate))) return candidate;
      candidate = addDays(candidate, 1);
    }
    return candidate;
  }

  async dayQuestion(state) {
    const today = todayInZone(this.config.fusoHorario);
    const todayAvailable = (await this.openSlotsForDate(today)).length > 0;
    const nextDate = this.nextSchedulableDate(addDays(today, 1));
    const options = todayAvailable
      ? { '1': today, '2': nextDate }
      : { '1': nextDate };
    state.opcoesDia = options;
    const lines = Object.entries(options)
      .map(([number, date]) => `${number} - ${date === today ? 'Hoje' : formatDate(date)}`)
      .join('\n');
    const template = this.config.perguntaDia || 'Para qual dia você quer agendar a ligação?';
    const question = template.includes('{{opcoesDia}}')
      ? template.replace('{{opcoesDia}}', lines)
      : `${template.split('\n\n')[0]}\n\n${lines}\n\nResponda com o número da opção.`;
    return { question, options };
  }

  async beginScheduling(sock, jid, state) {
    const { question, options } = await this.dayQuestion(state);
    const firstOption = Object.values(options)[0];
    if (firstOption !== todayInZone(this.config.fusoHorario)) {
      state.dataAgendamento = firstOption;
      state.etapa = 'faixa';
      await this.setState(jid, state);
      await this.send(sock, jid, `Hoje não há mais horários disponíveis. Vamos verificar os horários de ${formatDate(firstOption)}.\n\n${this.config.perguntaFaixa}`);
      return;
    }
    state.etapa = 'dia';
    await this.setState(jid, state);
    await this.send(sock, jid, question);
  }

  async start(sock, jid, pushName = '', phoneJid = '') {
    const telefone = (phoneJid || jid).split('@')[0].split(':')[0].replace(/\D/g, '');
    const state = {
      jid,
      ...(telefone ? { telefone } : {}),
      nome: pushName || '',
      etapa: 'cnpj',
      ultimaInteracao: new Date().toISOString(),
      lembretesNaEtapa: 0,
      concluido: false
    };
    await this.setState(jid, state);
    await this.send(sock, jid, this.config.mensagemInicial);
  }

  async handle(sock, jid, rawText, pushName = '', phoneJid = '', metadata = {}) {
    const text = String(rawText ?? '').trim();
    const value = norm(text);
    let state = await this.getState(jid);

    if (state?.pausadoPorAtendente) return;
    if (!text) {
      if (metadata.unsupported) {
        await this.send(sock, jid, 'No momento consigo ler apenas mensagens de texto por aqui. Pode digitar sua resposta?');
      }
      return;
    }

    if (['menu', 'reiniciar', 'recomecar', 'começar', 'comecar'].includes(value)) {
      await this.start(sock, jid, pushName, phoneJid); return;
    }
    if (!state) { await this.start(sock, jid, pushName, phoneJid); return; }
    state.nome ||= pushName || '';
    if (!state.telefone && phoneJid) {
      state.telefone = phoneJid.split('@')[0].split(':')[0].replace(/\D/g, '');
    }
    state.ultimaInteracao = new Date().toISOString();
    state.lembretesNaEtapa = 0;
    delete state.ultimoLembreteEm;

    if (state.etapa === 'cnpj') {
      if (['sim', 's', '1', 'tenho'].includes(value)) {
        state.cnpjAtivo = 'Sim'; state.etapa = 'faturamento'; await this.setState(jid, state);
        await this.send(sock, jid, this.config.perguntaFaturamento); return;
      }
      if (['nao', 'não', 'n', '2'].includes(value)) {
        state.cnpjAtivo = 'Não'; state.etapa = 'sem_cnpj'; state.concluido = true;
        await this.setState(jid, state); await this.send(sock, jid, this.config.mensagemSemCnpj); return;
      }
      await this.setState(jid, state);
      await this.send(sock, jid, 'Sua loja tem CNPJ ou MEI ativo? Responda *sim* ou *não*.'); return;
    }

    if (state.etapa === 'sem_cnpj') {
      await this.send(sock, jid, 'Quando tiver CNPJ ou MEI ativo, basta mandar uma mensagem aqui para iniciar novamente.'); return;
    }

    if (state.etapa === 'faturamento') {
      const options = {
        '1': 'Menos de R$ 5.000', '2': 'De R$ 5.000 a R$ 10.000', '3': 'De R$ 10.000 a R$ 15.000',
        '4': 'De R$ 15.000 a R$ 20.000', '5': 'R$ 20.000 ou mais'
      };
      let selected = options[text];
      if (!selected) {
        const digits = onlyDigits(text);
        if (digits && Number(digits) >= 1 && Number(digits) <= 5 && text.length <= 2) selected = options[digits];
        else if (digits.length >= 3) selected = `Valor aproximado informado: ${text}`;
      }
      if (!selected) { await this.setState(jid, state); await this.send(sock, jid, this.config.mensagemAjuda); return; }
      state.faturamento = selected; state.etapa = 'localidade';
      await this.setState(jid, state);
      await this.send(sock, jid, this.config.perguntaLocalidade); return;
    }

    if (state.etapa === 'localidade') {
      state.localidadeLoja = text;
      state.etapa = 'ramo';
      await this.setState(jid, state);
      await this.send(sock, jid, this.config.perguntaRamo); return;
    }

    if (state.etapa === 'ramo') {
      state.ramoLoja = text;
      state.etapa = 'contato';
      await this.setState(jid, state);
      await this.sendWithTyping(sock, jid, () => this.send(sock, jid, this.config.explicacaoOperacao));
      const proposalSent = await this.sendProposal(sock, jid);
      if (proposalSent) {
        state.propostaEnviadaEm = new Date().toISOString();
        if (typeof proposalSent === 'string') state.propostaMessageId = proposalSent;
        await this.setState(jid, state);
      }
      await this.sendWithTyping(sock, jid, () => this.sendProposalMessage(sock, jid));
      await this.sendWithTyping(sock, jid, () => this.send(sock, jid, this.config.perguntaContato)); return;
    }

    if (state.etapa === 'contato') {
      if (['1', 'agora', 'ligacao agora', 'quero uma ligacao agora'].includes(value)) {
        state.etapa = 'aguardando_ligacao'; state.preferenciaContato = 'Ligação agora'; state.concluido = true;
        await this.setState(jid, state);
        const notice = this.groupMessage(state, 'PEDIDO DE LIGAÇÃO AGORA');
        await this.notifyGroup(sock, notice);
        await this.send(sock, jid, this.config.mensagemLigacaoAgora); return;
      }
      if (['2', 'agendar', 'quero agendar'].includes(value)) {
        state.preferenciaContato = 'Agendar';
        await this.beginScheduling(sock, jid, state); return;
      }
      await this.setState(jid, state);
      await this.send(sock, jid, 'Como você prefere falar com a equipe?\n\n1 - Quero uma ligação agora\n2 - Quero agendar'); return;
    }

    if (state.etapa === 'dia') {
      const date = state.opcoesDia?.[text];
      if (!date) {
        const { question } = await this.dayQuestion(state);
        await this.setState(jid, state); await this.send(sock, jid, question); return;
      }
      if (date === todayInZone(this.config.fusoHorario) && !(await this.openSlotsForDate(date)).length) {
        const nextDate = this.nextSchedulableDate(addDays(date, 1));
        state.dataAgendamento = nextDate; state.etapa = 'faixa';
        await this.setState(jid, state);
        await this.send(sock, jid, `Hoje não há mais horários disponíveis. Vamos verificar os horários de ${formatDate(nextDate)}.\n\n${this.config.perguntaFaixa}`); return;
      }
      state.dataAgendamento = date; state.etapa = 'faixa'; await this.setState(jid, state);
      await this.send(sock, jid, this.config.perguntaFaixa); return;
    }

    if (state.etapa === 'faixa') {
      const window = this.config.janelas.find(x => x.id === text);
      if (!window) { await this.setState(jid, state); await this.send(sock, jid, this.config.perguntaFaixa); return; }
      const openSlots = new Set(await this.openSlotsForDate(state.dataAgendamento));
      const slots = buildSlots(window, this.config.intervaloMinutos).filter(time => openSlots.has(time));
      if (!slots.length) {
        const { question } = await this.dayQuestion(state);
        state.etapa = 'dia'; state.dataAgendamento = null; await this.setState(jid, state);
        await this.send(sock, jid, `Essa faixa não tem horários disponíveis. Escolha outra data.\n\n${question}`); return;
      }
      state.faixa = `${window.inicio} até ${window.fim}`; state.horariosDisponiveis = slots; state.etapa = 'horario';
      await this.setState(jid, state);
      await this.send(sock, jid, `${this.config.mensagemHorario}\n\n${slots.join('\n')}\n\nResponda com o horário. Exemplo: ${slots[0]}.`); return;
    }

    if (state.etapa === 'horario') {
      const listIndex = /^\d{1,2}$/.test(text) ? Number(text) - 1 : -1;
      const indexedTime = listIndex >= 0 ? state.horariosDisponiveis?.[listIndex] : '';
      const chosen = text.match(/^(\d{1,2})(?::([0-5]\d)|h([0-5]\d)?)?$/i);
      const hour = chosen ? Number(chosen[1]) : -1;
      const minute = chosen ? Number(chosen[2] ?? chosen[3] ?? 0) : -1;
      const time = indexedTime || (hour >= 0 && hour <= 23
        ? `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
        : '');
      if (!state.horariosDisponiveis?.includes(time) || isPast(state.dataAgendamento, time, this.config)) {
        await this.setState(jid, state);
        await this.send(sock, jid, `Por favor, escolha um dos horários disponíveis:\n\n${(state.horariosDisponiveis || []).filter(t => !isPast(state.dataAgendamento, t, this.config)).join('\n')}`); return;
      }
      const booking = {
        id: crypto.randomUUID(), jid, nome: state.nome, cnpjAtivo: state.cnpjAtivo,
        faturamento: state.faturamento, data: state.dataAgendamento, horario: time,
        status: 'agendado', criadoEm: new Date().toISOString()
      };
      if (!await reserveAgendamento(booking)) {
        state.horariosDisponiveis = await this.openSlotsForDate(state.dataAgendamento);
        let fallbackMessage;
        if (state.horariosDisponiveis.length) {
          fallbackMessage = `Esse horário acabou de ser reservado. Escolha outro:\n\n${state.horariosDisponiveis.join('\n')}`;
        } else {
          state.etapa = 'dia';
          state.dataAgendamento = null;
          fallbackMessage = `Essa faixa acabou de ficar sem horários. Escolha outra data:\n\n${(await this.dayQuestion(state)).question}`;
        }
        await this.setState(jid, state);
        await this.send(sock, jid, fallbackMessage);
        return;
      }
      state.horarioAgendado = time; state.etapa = 'agendado'; state.concluido = true;
      await this.setState(jid, state);
      await this.notifyGroup(sock, this.groupMessage(state, 'NOVO AGENDAMENTO', booking));
      await this.send(sock, jid, this.config.mensagemConfirmacao); return;
    }

    if (['agendado', 'aguardando_ligacao'].includes(state.etapa)) {
      await this.send(sock, jid, 'Seu atendimento já foi encaminhado para nossa equipe. Se precisar alterar alguma informação, responda *menu*.'); return;
    }

    await this.send(sock, jid, this.config.mensagemAjuda);
  }

  async sendProposal(sock, jid) {
    const file = new URL(`../${this.config.arquivoProposta}`, import.meta.url);
    try {
      const { default: fs } = await import('node:fs');
      if (!fs.existsSync(file)) {
        console.warn(`PDF da proposta não encontrado: ${file.pathname}. Coloque o PDF no caminho configurado.`); return false;
      }
      const result = await this.sendWithTyping(sock, jid, () => sock.sendMessage(jid, {
        document: fs.readFileSync(file), mimetype: 'application/pdf',
        fileName: file.pathname.split(/[\\/]/).pop()
      }));
      return result?.key?.id || true;
    } catch (error) {
      console.error('Falha ao enviar PDF:', error.message);
      return false;
    }
  }

  async sendProposalMessage(sock, jid) {
    await this.send(sock, jid, this.config.mensagemPdf);
  }

  async buildReminderMessage(state) {
    const custom = this.config.lembretesEtapa || {};
    switch (state.etapa) {
      case 'cnpj':
        return custom.cnpj || `Oi! Passando para confirmar: sua loja tem CNPJ ou MEI ativo? Pode responder *sim* ou *não*.`;
      case 'faturamento':
        return custom.faturamento || this.config.perguntaFaturamento;
      case 'localidade':
        return custom.localidade || this.config.perguntaLocalidade;
      case 'ramo':
        return custom.ramo || this.config.perguntaRamo;
      case 'contato':
        return custom.contato || this.config.perguntaContato;
      case 'dia': {
        const { question } = await this.dayQuestion(state);
        return custom.dia?.includes('{{opcoesDia}}')
          ? custom.dia.replace('{{opcoesDia}}', Object.entries(state.opcoesDia).map(([number, date]) => `${number} - ${formatDate(date)}`).join('\n'))
          : question;
      }
      case 'faixa':
        return custom.faixa || this.config.perguntaFaixa;
      case 'horario': {
        const agendamentos = await getAgendamentos();
        const booked = new Set(
          agendamentos
            .filter(x => x.data === state.dataAgendamento && x.status === 'agendado')
            .map(x => x.horario)
        );
        const available = (state.horariosDisponiveis || []).filter(
          t => !isPast(state.dataAgendamento, t, this.config) && !booked.has(t)
        );
        if (!available.length) {
          state.etapa = 'dia';
          state.dataAgendamento = null;
          state.horariosDisponiveis = [];
          const { question } = await this.dayQuestion(state);
          return `Os horários dessa faixa não estão mais disponíveis. Ainda quer agendar? Escolha outra data:\n\n${question}`;
        }
        state.horariosDisponiveis = available;
        const template = custom.horario || `${this.config.mensagemHorario}\n\n{{horarios}}\n\nResponda com o horário. Exemplo: {{exemplo}}.`;
        return template
          .replace('{{horarios}}', available.join('\n'))
          .replace('{{exemplo}}', available[0]);
      }
      default:
        return null;
    }
  }

  async processInactivityReminders(sock, nowMs = Date.now()) {
    const inactivityMin = Number(this.config.lembreteInatividadeMinutos ?? 10);
    const maxAgeMin = Number(this.config.lembreteJanelaMaximaMinutos ?? 120);
    const maxPerStage = Number(this.config.maxLembretesPorEtapa ?? 1);
    if (!Number.isFinite(inactivityMin) || inactivityMin <= 0 || maxPerStage <= 0) return 0;

    const minDelayMs = inactivityMin * 60_000;
    const maxAgeMs = maxAgeMin * 60_000;
    const all = await getAtendimentos();
    let sentCount = 0;

    for (const [jid, snapshot] of Object.entries(all)) {
      if (!snapshot || snapshot.concluido || snapshot.pausadoPorAtendente) continue;
      if (['sem_cnpj', 'aguardando_ligacao', 'agendado'].includes(snapshot.etapa)) continue;
      if ((snapshot.lembretesNaEtapa || 0) >= maxPerStage) continue;

      const lastInteractionMs = Date.parse(snapshot.ultimaInteracao);
      if (!Number.isFinite(lastInteractionMs)) continue;

      const elapsedMs = nowMs - lastInteractionMs;
      if (elapsedMs < minDelayMs) continue;
      if (Number.isFinite(maxAgeMs) && maxAgeMs > 0 && elapsedMs > maxAgeMs) continue;

      if (snapshot.ultimoLembreteEm) {
        const lastReminderMs = Date.parse(snapshot.ultimoLembreteEm);
        if (Number.isFinite(lastReminderMs) && (nowMs - lastReminderMs) < minDelayMs) continue;
      }

      const latest = await this.getState(jid);
      if (!latest || latest.concluido || latest.pausadoPorAtendente || latest.etapa !== snapshot.etapa || latest.ultimaInteracao !== snapshot.ultimaInteracao) {
        continue;
      }

      const stageBefore = latest.etapa;
      const message = await this.buildReminderMessage(latest);
      if (!message) continue;

      try {
        await this.send(sock, jid, message);
        if (latest.etapa !== stageBefore) {
          latest.ultimaInteracao = new Date(nowMs).toISOString();
          latest.lembretesNaEtapa = 0;
          delete latest.ultimoLembreteEm;
        } else {
          latest.lembretesNaEtapa = (latest.lembretesNaEtapa || 0) + 1;
          latest.ultimoLembreteEm = new Date(nowMs).toISOString();
        }
        await this.setState(jid, latest);
        sentCount += 1;
        console.log(`⏰ Lembrete de inatividade enviado para ${latest.telefone || jid} (etapa: ${latest.etapa}).`);
      } catch (error) {
        console.error(`Falha ao enviar lembrete para ${jid}:`, error.message);
      }
    }

    return sentCount;
  }

  async processUpcomingBookingReminders(sock, nowMs = Date.now()) {
    const bookings = await getAgendamentos();
    let sentCount = 0;
    for (const booking of bookings) {
      if (booking.status !== 'agendado' || booking.lembreteLigacaoEnviadoEm) continue;
      const appointmentMs = zonedTimestamp(booking.data, booking.horario, this.config.fusoHorario);
      const minutesUntil = (appointmentMs - nowMs) / 60_000;
      if (minutesUntil < 10 || minutesUntil > 15) continue;
      const minutes = Math.round(minutesUntil);
      const message = `⏰ Ligação em ${minutes} min: ${booking.nome || 'Lead'} às ${booking.horario} (${formatDate(booking.data)}).`;
      if (!await this.notifyGroup(sock, message)) continue;
      const marked = await markAgendamentoReminder(booking.id, new Date(nowMs).toISOString());
      if (marked) sentCount += 1;
    }
    return sentCount;
  }

  groupMessage(state, title, booking = null) {
    const phone = state.telefone || state.jid.replace('@s.whatsapp.net', '').replace('@lid', '');
    const date = booking?.data ? booking.data.split('-').reverse().join('/') : null;
    return `📣 *${title} — PONTO DE COLETA SHOPEE*\n\n👤 Nome: ${state.nome || 'Não informado'}\n📱 WhatsApp: ${phone}\n🏢 CNPJ/MEI ativo: ${state.cnpjAtivo || 'Não informado'}\n💰 Faturamento: ${state.faturamento || 'Não informado'}\n📍 Cidade/bairro: ${state.localidadeLoja || 'Não informado'}\n🏪 Ramo da loja: ${state.ramoLoja || 'Não informado'}\n${booking ? `📅 Data: ${date}\n🕒 Horário: ${booking.horario} (Brasília)\n` : ''}\n➡️ Preferência: ${state.preferenciaContato || 'Não informada'}\n📝 Etapa: ${state.etapa}`;
  }
}
