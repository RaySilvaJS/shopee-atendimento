# Shopee Atendimento Local (Node.js + Baileys + JSON)

Bot de atendimento para WhatsApp com fluxo inspirado nas capturas enviadas. Os leads, etapas e agendamentos ficam em arquivos JSON locais. Os avisos são enviados a um grupo interno do WhatsApp.

## Requisitos
- Windows 10/11
- Node.js 20 ou superior
- WhatsApp Business no celular
- O computador precisa permanecer ligado e conectado à internet enquanto o bot estiver atendendo

## Instalação
1. Extraia a pasta do projeto.
2. Instale Node.js 20+ caso ainda não tenha.
3. Abra a pasta no VS Code.
4. No terminal, execute:

```bash
npm install
```

5. Coloque o PDF comercial em `media/Proposta-Ponto-de-Coleta-Shopee.pdf`.
6. Edite `config.json` e preencha `administradores` com seu número em formato internacional, somente números. Exemplo: `5511999999999`.
7. Execute:

```bash
npm start
```

8. Escaneie o QR Code em WhatsApp Business > Aparelhos conectados > Conectar aparelho.

A sessão fica na pasta `auth`. Não compartilhe essa pasta: ela contém credenciais da sua conta.

## Configurar o grupo interno
1. Você pode colar diretamente o **link de convite do grupo** (ex.: `https://chat.whatsapp.com/...`) em `grupoInternoJid` no `config.json`:
```json
"grupoInternoJid": "https://chat.whatsapp.com/SEU_CODIGO_AQUI"
```
   Ao conectar, o bot consulta o ID real do grupo (`...@g.us`), entra no grupo caso ainda não participe, salva automaticamente o ID no `config.json` e envia uma mensagem de confirmação com as informações do PC.

2. Alternativamente, se preferir informar o ID manualmente:
   - Adicione o número conectado ao bot ao grupo interno de atendimento.
   - No `config.json`, inclua seu telefone em `administradores`, por exemplo:
```json
"administradores": ["5511999999999"]
```
   - Com o bot conectado, envie `!grupos` em uma conversa privada com o número do bot, usando um número autorizado em `administradores`, copie o ID (`1203630...@g.us`) e cole em `grupoInternoJid`.

O bot não responde mensagens dentro de grupos. O grupo interno serve somente para receber notificações de novos pedidos de ligação e agendamentos.

## Arquivos locais
- `data/leads.json`: cadastro e respostas dos interessados.
- `data/leads.csv`: exportação automática dos leads, compatível com Excel.
- `data/atendimentos.json`: etapa atual de cada conversa, permitindo retomar após reiniciar.
- `data/agendamentos.json`: ligações agendadas e status.
- `auth/`: sessão criptográfica do WhatsApp.
- `config.json`: mensagens, horários, grupo e administradores.

Faça backup periódico de `data/` e `auth/`. Não coloque esses arquivos em repositórios públicos.

## Horários
O fluxo oferece hoje e o próximo dia disponível nas janelas 13:00–15:00 e 16:00–18:00, com intervalos de 30 minutos. Horários passados e já reservados são removidos; depois do último horário do dia, o bot segue direto para a próxima data. Defina `pularDomingo` como `true` em `config.json` para não oferecer domingos. As respostas de horário aceitam, por exemplo, `14:00`, `14`, `14h`, `14h30` ou o número da posição na lista.

Após informar o faturamento, o lead também informa cidade/bairro e ramo da loja. O bot sinaliza “digitando” e aguarda o intervalo configurado em `typingDelayMs` antes do envio da explicação, proposta e pergunta de contato. Mensagens de áudio, imagem, figurinha e outros formatos sem texto recebem um aviso para o cliente responder por escrito.

Quando uma mensagem enviada manualmente pelo WhatsApp Business é detectada em uma conversa com fluxo ativo, o atendimento automático e os lembretes são pausados para aquele contato. Envie `!retomar` manualmente na conversa para reativá-lo.

O grupo interno recebe um aviso 10–15 minutos antes de ligações agendadas. A disponibilidade e a reserva do horário são verificadas de forma serializada para evitar duplicidades.

## PDF da proposta
O PDF não foi incluído porque não foi enviado nesta conversa. Coloque seu arquivo no caminho indicado ou altere `arquivoProposta` no `config.json`. Se o PDF não existir, o bot continua o atendimento e registra um aviso no terminal.

## Comandos administrativos
- `!grupos`: lista os grupos dos quais o WhatsApp conectado participa.
- `!status`: mostra quantidade de leads e agendamentos ativos.
- `!agenda` ou `!hoje`: lista as ligações agendadas para hoje, numeradas.
- `!concluir <número>`: marca como concluído o agendamento correspondente da lista de hoje.
- `!cancelar <número>`: cancela o agendamento correspondente da lista de hoje e libera o horário.
- `!funil`: mostra os leads por etapa, respostas qualificadoras, propostas enviadas/lidas e agendamentos ativos. A leitura do PDF depende do recibo de leitura do WhatsApp.
- `menu`: enviado pelo cliente, reinicia o fluxo de atendimento.

Os comandos administrativos só funcionam para os telefones listados em `administradores`.

## Observações importantes
- Baileys é uma integração não oficial, não é afiliada nem endossada pelo WhatsApp. Mudanças no WhatsApp podem causar desconexões ou exigir atualização da biblioteca. O uso pode estar sujeito aos termos e limites da plataforma.
- Não existe garantia de funcionamento 100% contínuo. Use atendimento humano como contingência e evite mensagens em massa ou contatos sem consentimento.
- Este projeto não faz cadastro em sites nem usa banco de dados externo. `npm install` baixa as bibliotecas necessárias do registro npm.
- Os JSON são arquivos locais e não devem ser editados enquanto o bot estiver gravando neles.
- O fluxo é uma implementação inicial; teste com um número de teste antes de usar com clientes reais.
