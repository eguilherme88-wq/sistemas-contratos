# Partner — Gestão de Contratos

Sistema web de gestão de contratos, instalável como aplicativo (PWA) em:

- **Windows e Linux** — Google Chrome ou Microsoft Edge (abre em janela própria e cria atalho no menu Iniciar / lançador de aplicativos)
- **Android (celular e tablet)** — Chrome, Edge ou Samsung Internet
- **iPhone e iPad** — Safari → Compartilhar → *Adicionar à Tela de Início*
- **Mac** — Safari → Arquivo → *Adicionar ao Dock*, ou Chrome/Edge

O botão **Instalar aplicativo** fica no menu lateral (e na tela de login). Quando o navegador permite, ele abre a instalação direto; caso contrário, mostra o passo a passo do dispositivo.

## Publicação (GitHub Pages)

1. Envie todos os arquivos deste repositório para a branch `main`.
2. Em **Settings → Pages**, escolha *Deploy from a branch* → `main` → `/ (root)`.
3. Acesse `https://<usuario>.github.io/<repositorio>/`.

Todos os caminhos são relativos, então o app funciona com qualquer nome de repositório.

## Isolamento em relação aos outros apps

Todos os repositórios publicados em `<usuario>.github.io` dividem o mesmo domínio. Para não haver conflito:

| Item | Como está isolado |
|---|---|
| Identidade do app (`id` do manifesto) | `./?app=partner-contratos`, vinculado à pasta do repositório |
| Escopo do app e do service worker | `./`, ou seja, só a pasta deste repositório |
| Cache | prefixo `partner-contratos-`; o service worker só apaga os próprios caches |
| Requisições externas (Firebase, CDNs) | não são interceptadas |
| Janela | `launch_handler` reaproveita a janela já aberta do Partner, sem abrir duplicadas |

## Atualizar o app

Ao publicar uma nova versão do `index.html`, os apps instalados já recebem a página nova (a página é buscada primeiro na rede). Se trocar ícones, aumente `VERSAO` em `sw.js` (ex.: `v2`).

## Banco de dados (Firebase)

Os dados ficam no projeto Firebase `partner-contratos` (plano gratuito Spark):

- **Login**: Firebase Authentication, por e-mail e senha.
- **Dados**: Cloud Firestore (`contratos`, `contratosExternos`, `partes`, `tiposServico`, `perfis`, `senhas`, `config`).
- **Arquivos dos contratos externos**: guardados no próprio Firestore, em partes de 700 KB (`arquivos`), porque o Storage exige o plano pago.
- **Regras de acesso**: `firestore.rules` (publicar em Firestore → Regras sempre que mudar).

No primeiro acesso, se ainda não houver administrador, a tela de login oferece criar a conta de administrador e copiar os dados do sistema antigo (Supabase). A cópia também pode ser feita depois em **Usuários → Importar do sistema antigo**.

Limitações do plano gratuito:

- **Assinatura no Autentique** precisa de um servidor de integração próprio (campo "Servidor de integração"); sem ele, o envio fica desativado. O servidor está pronto em `servidor-autentique/` (Cloudflare Workers, plano gratuito); veja o passo a passo em `servidor-autentique/README.md`.
- O administrador **não define a senha de outro usuário**: o sistema envia um e-mail de redefinição para o próprio usuário.
- Ao excluir um usuário, o perfil é removido (ele perde o acesso), mas a conta de login continua listada em Authentication no console do Firebase.

## Propostas Comerciais (integração com o Partner Precificação SaaS)

O menu **Propostas Comerciais** mostra, em tempo real, as propostas geradas no sistema de precificação (`precificacao-saas`), **sem pedir senha**.

- O sistema de precificação publica uma cópia das propostas (com clientes, módulos, sistemas e dados da empresa) em `integracaoContratos/{chave}`, no Firebase dele. A chave é aleatória (256 bits) e fica guardada no banco deste sistema (`config/integracaoPrecificacao`), visível só para quem tem perfil.
- **Ativação (uma única vez):** um Administrador abre o menu e informa o e-mail e a senha da precificação. A senha não é guardada; o sistema só busca a chave e salva. Depois disso, todos os usuários e aparelhos conectam sozinhos.
- O sistema de contratos só lê as propostas; não altera nada na precificação.
- **Gerar contrato**: preenche um novo contrato com o cliente (cadastrado automaticamente em Contratantes, se ainda não existir), a empresa contratada, a vigência de 12 meses, o valor (12 parcelas ou à vista), o meio de pagamento e o objeto com a lista de módulos. O contrato fica vinculado à proposta (`propostaId`) e a lista passa a mostrar o número do contrato.
- **Unificar propostas em um contrato**: marque a caixa de seleção de duas ou mais propostas aceitas (e ainda sem contrato) do mesmo cliente e clique em **Unificar em um contrato**. O sistema soma os valores e as mensalidades, junta módulos e serviços no objeto e no Anexo I (separados por proposta) e vincula o contrato a todas elas (`propostaIds`).
- Para usuários de nível Master/Usuário, libere o acesso em **Usuários e Acessos → Propostas Comerciais**.

## Estrutura

```
index.html              sistema
manifest.webmanifest    dados do aplicativo (nome, ícones, cores, escopo)
sw.js                   service worker (instalação e uso sem conexão da tela inicial)
firestore.rules         regras de acesso do banco Firestore
icons/                  ícones 32, 180, 192, 512 e versões "maskable"
```

## Modelos por Empresa

No menu **Modelos de Contrato** ficam o **Modelo Padrão** e os **Modelos por Empresa**.

- Na tela **Modelo Padrão**, o campo **Empresa deste modelo** escolhe o que está sendo editado: "Todas as empresas" edita o Modelo Padrão; escolhendo uma empresa, o editor carrega o modelo dela (ou uma cópia do padrão) e o botão salva como modelo daquela empresa.
- **Subcláusulas condicionais**: cada subcláusula tem o seletor *Sempre / Só quando houver mensalidade / Só quando houver serviço de pagamento único / Só quando houver serviços*. Em contratos gerados de proposta, as que não se aplicam saem do contrato (editor, visualização, PDF e minuta) e a numeração se ajusta. Em contratos sem proposta, todas aparecem.
- O botão **＋ Cláusulas de serviços e vencimento** inclui na cláusula de preço o valor dos serviços (`[VALOR_SERVICOS]`, `[VALOR_SERVICOS_EXTENSO]`), a forma de pagamento e o vencimento (`[VENCIMENTO_SERVICOS]`), e marca as subcláusulas de mensalidade como condicionais. Depois é só conferir e salvar.
- Cada contratante pode ter um modelo de cláusulas próprio. Ao criar um contrato (inclusive a partir de uma proposta comercial), o sistema usa o modelo da empresa; sem modelo próprio, usa o Modelo Padrão.
- Em um contrato com status **Minuta**, o botão **Editar texto das cláusulas** permite alterar o texto só daquele contrato. Havendo alteração, aparece **Salvar como modelo desta empresa**, que grava (ou substitui) o modelo do contratante. Os campos entre colchetes continuam variáveis, e os contratos já existentes não mudam.
- Uma minuta sem alteração de texto acompanha o modelo vigente (da empresa ou o padrão). Contratos fora de Minuta mantêm as cláusulas gravadas neles.
- Os modelos ficam no Firestore em `config/modeloEmpresa-<id do contratante>` (não é preciso alterar as regras).

## Análise da minuta pelo cliente

No contrato em **Minuta**, o painel **Análise da Minuta pelo Cliente** envia um link por e-mail (aplicativo padrão ou Gmail) ou WhatsApp, ou copia o link.

- O link abre o portal `minuta.html?r=<token>`, com a minuta já com os dados do contrato. Embaixo de cada cláusula há um campo de observação/dúvida.
- O cliente informa o nome e clica em **Minuta aprovada** ou **Enviar dúvidas**. Cada versão só pode ser respondida uma vez.
- No contrato, o status muda sozinho (em tempo real). Com dúvidas, a equipe vê cada uma, escreve a resposta, ajusta o texto se precisar e envia a **nova versão pelo mesmo link**. O portal mostra as dúvidas anteriores com as respostas. Isso se repete até a aprovação.
- A lista de contratos mostra "Em análise pelo cliente", "Cliente enviou dúvidas" ou "Aprovada pelo cliente".
- Dados em `revisoesMinuta/{token}`; o link vale 30 dias e é renovado a cada nova versão. **É preciso publicar o `firestore.rules` atualizado no console do Firebase.**
