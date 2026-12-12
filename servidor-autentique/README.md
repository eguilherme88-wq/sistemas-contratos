# Servidor de integração com o Autentique

Pequeno servidor no **Cloudflare Workers** (plano gratuito). Ele guarda o token da API do Autentique, que não pode ficar no navegador, e faz a ponte entre o sistema de contratos e o Autentique.

O que ele faz:
- cria o documento no Autentique e envia o convite de assinatura por e-mail (contratos e aditivos);
- consulta quem já visualizou, assinou ou recusou;
- devolve o link do PDF assinado.

As testemunhas assinam como testemunha (`SIGN_AS_A_WITNESS`). As demais partes assinam como parte (`SIGN`).

## Instalação pelo painel da Cloudflare (sem instalar nada)

1. Entre em https://dash.cloudflare.com → **Workers & Pages** → **Create** → **Create Worker**.
2. Dê o nome `partner-autentique`, clique em **Deploy** e depois em **Edit code**.
3. Apague o código de exemplo, cole todo o conteúdo de `worker.js` e clique em **Deploy**.
4. Em **Settings → Variables and Secrets**, adicione:
   - `AUTENTIQUE_TOKEN`, do tipo **Secret**: o token gerado no Autentique em *Configurações → API*;
   - `INTEGRACAO_CHAVE`, do tipo **Secret**: uma senha longa inventada por você, com 30 caracteres ou mais;
   - `ORIGENS`, do tipo **Text**: `https://eguilherme88-wq.github.io`;
   - opcional: `AUTENTIQUE_SANDBOX`, do tipo **Text**: `true` para testar sem validade jurídica, `false` em produção.
5. Abra o endereço do worker (ex.: `https://partner-autentique.<sua-conta>.workers.dev`). A resposta deve mostrar `"configurado": true`.
6. No sistema de contratos, em qualquer contrato, preencha:
   - **Servidor de integração**: o endereço do worker;
   - **Chave do servidor**: a mesma `INTEGRACAO_CHAVE`.

   O navegador guarda os dois campos, então a configuração vale para todos os contratos e aditivos daquele aparelho.

## Instalação pela linha de comando (alternativa)

```bash
cd servidor-autentique
npx wrangler login
npx wrangler secret put AUTENTIQUE_TOKEN
npx wrangler secret put INTEGRACAO_CHAVE
npx wrangler deploy
```

## Rotas

| Método | Rota | Uso |
|---|---|---|
| GET | `/` | verificação: mostra se o servidor está configurado |
| POST | `/documentos` | `{ nome, arquivoNome, pdfBase64, signatarios: [{ nome, email, papel }] }` → `{ id, url, sandbox, signatarios }` |
| GET | `/documentos/:id` | `{ id, url, arquivoAssinado, signatarios: [{ email, status, link, assinadoEm }] }` |

Toda chamada, exceto a verificação, precisa do cabeçalho `X-Integracao-Chave` e vir de um endereço listado em `ORIGENS`.

## Login por reconhecimento facial

O mesmo worker também faz o login por reconhecimento facial. Quem reconhece o rosto é o próprio aparelho: Windows Hello no PC, Face ID no iPhone e iPad, desbloqueio facial ou digital no Android. A imagem do rosto não sai do aparelho. O worker confere a assinatura do aparelho e devolve um token de acesso do Firebase.

Para ativar:

1. No console do Firebase, abra **Configurações do projeto → Contas de serviço** e clique em **Gerar nova chave privada**. Um arquivo `.json` será baixado. Guarde-o com cuidado: ele dá acesso total ao projeto.
2. Na Cloudflare, abra o worker e vá em **Settings → Variables and Secrets**. Adicione `FIREBASE_SERVICE_ACCOUNT` do tipo **Secret**, colando como valor **todo o conteúdo** do arquivo `.json`.
3. Ainda na Cloudflare, clique em **Edit code**, cole o `worker.js` atualizado e clique em **Deploy**.
4. Abra o endereço do worker no navegador. A resposta deve mostrar `"reconhecimentoFacial": true`.
5. Publique o `firestore.rules` atualizado no Firebase. Ele traz as coleções `passkeys` e `publico`.
6. Entre no sistema uma vez como **administrador**. Isso publica o endereço do servidor para a tela de acesso.

Depois disso, cada usuário entra no sistema com e-mail e senha, clica no ícone de rosto no topo da tela e escolhe **Ativar neste aparelho**. A ativação precisa ser feita em cada computador, celular ou tablet. Nas próximas vezes, basta usar o botão **Entrar com reconhecimento facial** na tela de acesso.

No Windows, o reconhecimento facial depende do **Windows Hello**, configurado em *Configurações → Contas → Opções de entrada*. O rosto só funciona com uma câmera compatível com o Windows Hello. Sem ela, o Windows pede a digital ou o PIN.

Rotas: `POST /passkey/registro/opcoes`, `POST /passkey/registro/concluir` (estas duas exigem o ID token do Firebase), `POST /passkey/login/opcoes` e `POST /passkey/login/concluir`.

### Reconhecimento pela câmera comum (sem Windows Hello)

Para computadores sem câmera compatível com o Windows Hello, o sistema também aceita o rosto pela webcam comum, **somente em computadores autorizados**:

- O usuário entra com e-mail e senha, clica no ícone de rosto no topo e escolhe **Cadastrar meu rosto pela câmera neste computador**. A câmera pede para olhar de frente, virar o rosto para os dois lados e voltar ao centro (isso barra uma foto parada).
- O navegador calcula uma medida numérica do rosto (biblioteca face-api.js); a foto não é guardada. O worker grava a medida na coleção `rostos` e devolve uma chave secreta, que fica só naquele computador.
- No acesso, o worker confere a chave do computador, compara a medida (limite `LIMIAR_ROSTO = 0.45`) e bloqueia o acesso pela câmera por 15 minutos depois de 5 tentativas sem reconhecer.

É menos seguro que o Windows Hello: um vídeo da pessoa, mostrado no próprio computador autorizado, pode enganar a câmera. Use em computadores de uso pessoal.

Para ativar, cole o `worker.js` atualizado na Cloudflare e publique o `firestore.rules` atualizado (coleção `rostos`).

Rotas: `POST /rosto/cadastrar` (exige o ID token do Firebase) e `POST /rosto/entrar`.
