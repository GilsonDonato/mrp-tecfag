# 📖 Manual Operacional v2.4 — Gestão de Peças Sob Encomenda & Reposição (`Tecfag MRP II`)

- **Link Direto de Acesso:** `https://tecfag-mrp.onrender.com/pecas`
- **Manual Web / Impressão:** `https://tecfag-mrp.onrender.com/manual-pecas`
- **Manual em PDF:** `https://tecfag-mrp.onrender.com/manual-pecas.pdf`

> [!IMPORTANT]
> **Regra de Ouro #1 — Fim da Espera no Cadastro ERP Antes da Venda:** Quando um cliente pede uma peça sem estoque e sem cadastro, o sistema gera na hora um **Pré-SKU provisório (`TMP-PEC-XXXX`)** para cotação imediata no Brasil ou na China. O cadastro oficial no ERP **só ocorre depois que o cliente aprova o orçamento**.

> [!TIP]
> **Regra de Ouro #2 — Lista & Planilha Consolidada por Fornecedor (Zero Card por Card):** Na aba **`📦 Lista por Fornecedor (Compras & Planilha)`**, o sistema agrupa automaticamente todas as peças de todos os cards por fabricante, **soma quantidades de peças iguais**, gera a **Planilha Excel (`.xlsx`) por fornecedor (ou geral com abas separadas)** e permite lançar cotações e fechar **Pedidos de Compra (OC/PO / Container) em lote** sem precisar abrir card por card!

> [!WARNING]
> **Regra de Ouro #3 — Governança & Trava de Responsabilidade por Etapa:** Todos os usuários podem abrir os cards e consultar/baixar planilhas, mas **somente os responsáveis oficiais da etapa atual podem alterar campos, lançar preços ou registrar compras** (`✏️ Sua Etapa` vs `🔒 Consulta`). Administradores Master (**Gilson** e **Fernando**) possuem chave-mestra total e gerenciam permissões em **`🛡️ Responsáveis por Etapa`**.

> [!NOTE]
> **Regra de Ouro #4 — Integração Automática com Máquinas Segregadas (Local 0013):** Solicitações geradas pelo módulo **`🛠️ Segregados (/segregados)`** entram identificadas em **Laranja-Cobre (`ORIGEM: MÁQUINA SEGREGADA 0013`)**, **pulam automaticamente a Etapa 3 (Proposta Comercial ao Cliente)** e, ao marcar **`📦 Chegou na Doca!`**, avançam automaticamente a máquina segregada para a Oficina no Local 0013!

---

## 1. Matriz Oficial de Responsáveis & Equipe Autorizada (Abertura + Etapas 1 a 6)

| Atividade / Etapa | Responsável(is) Autorizado(s) p/ Edição | Demais Usuários | Ação Principal |
| :--- | :--- | :--- | :--- |
| **➕ Abertura da Solicitação** | **Guilherme Bertola** (`vendas18@tecfag.com.br`), **Raiane Aguiar** (`assistencia@tecfag.com.br`), **Maria Vitória** (`assistencia4@tecfag.com.br`), **Keicy Cardoso** (`vendas21@tecfag.com.br`) e **Matheus Henrique** (`assistencia7@tecfag.com.br`) | 🔒 Bloqueado | Cadastrar Cliente + E-mail do Cliente + Máquina(s) + Foto(s). |
| **1️⃣ Etapa 1 — Triagem Técnica** | **Jhenifer** (`jhenifer` / `adm@tecfag.com.br`) | 🔒 Somente Consulta + Chat | Revisar Cód. Antigo / Inglês, definir Brasil vs. Importação **ou isolar item já cadastrado e c/ estoque no ERP**. |
| **2️⃣ Etapa 2 — Cotação & Preço** | **Jhenifer** (`jhenifer` / `adm@tecfag.com.br`) | 🔒 Somente Consulta + Chat | Cotar por card ou em lote na aba **`📦 Lista por Fornecedor`** (Excel `.xlsx` + `FOB×Dólar×2×2`). |
| **3️⃣ Etapa 3 — Proposta & Decisão** | **Guilherme Bertola**, **Raiane Aguiar**, **Maria Vitória**, **Keicy Cardoso** e **Matheus Henrique** | 🔒 Somente Consulta + Chat | Enviar proposta oficial c/ logo Tecfag p/ e-mail do cliente e confirmar Aprovação/Declínio. |
| **4️⃣ Etapa 4 — Fila Cadastro ERP** | **Jhenifer** (`jhenifer` / `adm@tecfag.com.br`) | 🔒 Somente Consulta + Chat | Cadastrar SKU Oficial no ERP (só vendas aprovadas sob encomenda!) e confirmar De-Para. |
| **5️⃣ Etapa 5 — Compra & Trânsito** | **Jhenifer** (`jhenifer` / `adm@tecfag.com.br`) | 🔒 Somente Consulta + Chat | Baixar Planilha de Compra por Fornecedor e registrar OC/PO, Rastreio ou Container **em lote**. |
| **6️⃣ Etapa 6 — Doca & NF Saída** | **Jhenifer** (`jhenifer` / `adm@tecfag.com.br`) | 🔒 Somente Consulta + Chat | Dar entrada na doca, emitir Etiqueta Reservada por cliente e informar NF de Saída. |
| **👑 Chave-Mestra Admin** | **Gilson Donato** (`gilson` / `admin`) e **Fernando** (`fernando`) | Acesso Total Irrestrito | Editar/destravar qualquer etapa, excluir cards e gerenciar `🛡️ Responsáveis por Etapa`. |

---

## 2. Passo a Passo Operacional Completo

### Passo 1 — Abertura da Solicitação, Alerta Anti-Duplicidade & Multi-Máquinas (`Equipe Comercial & Assistência`)
1. No MRP Tecfag, acesse **⚙️ Peças & Reposição ↗** (`/pecas`) e clique em **➕ Nova Solicitação de Peça**.
2. **Cliente & E-mail:** Busque pelo nome ou CNPJ (puxa telefone e **📧 E-mail do Cliente** do ERP). Em emergências, marque **🔥 MÁQUINA PARADA NO CLIENTE!**.
3. **Máquina & Dica Anti-Pesquisa Errada:** Selecione a máquina (preenche automático **🏷️ Cód. Antigo** e **🏭 Fabricante**). Ao digitar 3+ letras no nome da peça, o sistema alerta automaticamente caso já exista item similar na Árvore da Máquina ou no ERP (`PAPC...`).
4. Para peças de outra máquina no mesmo chamado, clique em **🔄 Peça de OUTRA Máquina? Clique aqui** na linha daquele item e anexe a **📷 Foto da Peça**.

### Passo 2 — Triagem Técnica & Isolamento de Peça Já em Estoque no ERP (`Jhenifer` — Etapa 1)
1. Na Aba **1️⃣ Escopo, Máquina & Triagem**, defina **🇧🇷 Compra Interna no Brasil**, **🌎 Cotar Ambos** ou **🇨🇳 Importação Obrigatória**.
2. **Peça Já Cadastrada e Com Estoque no ERP:** Selecione **📦 Já Cadastrado & C/ Estoque (Atender pelo ERP)**, informe o **🔎 SKU Oficial Existente no ERP** e a orientação ao vendedor. O sistema cria um **Banner Verde com botão `📋 Copiar SKU`** para o vendedor faturar na hora pelo ERP e isola essa peça de todas as etapas e planilhas de compra, seguindo o card só com o restante! (Se 100% do card já tiver estoque, clique em **✅ Concluir Card — 100% Atendido pelo Estoque Atual**).

### Passo 3 — Como Usar a Aba `📦 Lista por Fornecedor (Compras & Planilha)` (Sem Abrir Card por Card!)
Em vez de entrar de card em card, clique na aba **`📦 Lista por Fornecedor (Compras & Planilha)`**:
1. **Escolha uma das 3 fases no topo:**
   - **🛒 1. Prontas p/ Comprar (Aprovadas):** Todas as peças com venda aprovada e SKU ERP pronto aguardando emissão do pedido ao fornecedor.
   - **🔎 2. Para Cotar no Fornecedor:** Todas as peças na Etapa 2 aguardando cotação.
   - **🚚 3. Já Pedidas / Em Trânsito:** Todas as peças cujo pedido (`OC / PO`) já foi emitido.
2. **Selecione o Fornecedor na coluna da esquerda:** O sistema exibe na direita **todas as peças daquele fornecedor** vindas de vários cards diferentes!
3. **Gere a Planilha Excel (`.xlsx`) em 1 Clique:**
   - **📥 Baixar Planilha deste Fornecedor (`.xlsx`):** Gera o Excel exclusivo daquele fornecedor com **2 abas**:
     - *Aba 1 (`PEDIDO FORNECEDOR` / `COTACAO FORNECEDOR`)*: **Soma automaticamente peças iguais da mesma máquina**, oculta códigos internos Tecfag, usa `Cód. Antigo` e `PCS`/`UN` — pronta para enviar ao fornecedor!
     - *Aba 2 (`CONTROLE INTERNO CARDS`)*: Relaciona cada unidade ao seu `SOL-PEC`, Cliente, Urgência e SKU Oficial ERP para conferência interna e separação na Doca.
   - **📥 Planilha Geral — Todos os Fornecedores (`.xlsx`):** Gera um único arquivo Excel contendo **Resumo Geral + 1 aba separada pronta para cada Fornecedor**!
4. **Atualize Todos os Cards em Lote no Rodapé da Tabela:**
   - Na fase **🔎 Para Cotar**: digite os custos unitários (`US\$` FOB ou `R\$`) na própria lista e clique em **🚀 Salvar & Liberar Cards Prontos p/ Vendedor (Etapa 3)** — o sistema calcula `FOB × Dólar × 2 × 2` e avança automaticamente todos os cards 100% cotados!
   - Na fase **🛒 Prontas p/ Comprar**: preencha uma única vez a **Modalidade**, o **Nº da OC/PO** (ou escolha um **🚢 Container Aberto do Comex**), Rastreio e ETA e clique em **✅ Confirmar Compra em Lote** — todos os cards daquele fornecedor são atualizados simultaneamente!

### Passo 4 — Envio Direto da Proposta Oficial c/ Logo Tecfag & Decisão (`Equipe Comercial & Assistência` — Etapa 3)
1. Na Aba **3️⃣ Orçamento p/ Cliente & Decisão**, clique em **📧 Enviar Proposta Oficial p/ E-mail do Cliente Agora** (com Logo Oficial Grupo Tecfag no cabeçalho, fotos e `Reply-To` + `CC` automáticos para quem solicitou).
2. Se o cliente aprovar, clique em **✅ Confirmar Venda Aprovada!**. Se declinar, encerre sem gastar tempo no ERP.

### Passos 5 e 6 — Fila Expressa ERP & Recebimento Carimbado na Doca (`Jhenifer` — Etapas 4, 5 e 6)
1. **Etapa 4 (Fila ERP):** Na aba **📋 Fila Expressa Cadastro ERP**, cadastre apenas as peças novas aprovadas e confirme o **SKU Oficial ERP** (liberando-as automaticamente para a lista **🛒 Prontas p/ Comprar**).
2. **Etapa 6 (Doca & NF Saída):** Mesmo comprando vários cards juntos numa única PO por fornecedor, na chegada física basta marcar **📦 Chegou na Doca!**, imprimir a **🏷️ Etiqueta de Reserva por Cliente** e finalizar com a **NF de Saída**.
