const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
let pdfParse = null;
try { pdfParse = require('pdf-parse'); } catch (e) {}

/**
 * Módulo Piloto / Página Teste Isolada: Esteira Única de Checklist Técnico & Liberação de Pedidos
 * Rotas: /checklist-pedidos e /api/order-checklist-test/*
 * - Banco SQLite 100% isolado: tecfag_checklist_teste.db (Modo WAL — zero impacto no banco principal do MRP, Kanban ou E-mails de segunda-feira)
 * - Visibilidade restrita inicialmente apenas ao Administrador / Gilson (com opção de liberar convidados específicos para teste)
 * - Motor de Checklist Técnico por família de SKU conectado em modo somente-leitura ao catálogo data/products.json
 * - Travas rígidas Pré-NF (impede faturamento sem checklist técnico 100% compatível e validado pelo Back Office)
 */
module.exports = function registerOrderChecklistTestModule({
    app,
    mrpDb,
    authenticateToken,
    DB_DIR
}) {
    const TEST_DB_PATH = path.join(DB_DIR, 'tecfag_checklist_teste.db');
    const DANFE_DIR = path.join(DB_DIR, 'checklist_teste_danfes');
    const PRODUCTS_JSON_PATH = path.join(__dirname, '..', 'data', 'products.json');

    if (!fs.existsSync(DB_DIR)) {
        try { fs.mkdirSync(DB_DIR, { recursive: true }); } catch (e) {}
    }
    if (!fs.existsSync(DANFE_DIR)) {
        try { fs.mkdirSync(DANFE_DIR, { recursive: true }); } catch (e) {}
    }

    const danfeUpload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 12 * 1024 * 1024 }
    });

    // Catálogo de produtos em cache somente-leitura
    let cachedProducts = null;
    function getCatalogProducts() {
        if (cachedProducts) return cachedProducts;
        try {
            if (fs.existsSync(PRODUCTS_JSON_PATH)) {
                const raw = fs.readFileSync(PRODUCTS_JSON_PATH, 'utf8');
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    cachedProducts = parsed;
                    return cachedProducts;
                }
            }
        } catch (err) {
            console.error('[CHECKLIST TESTE] Erro ao ler products.json:', err.message);
        }
        cachedProducts = [];
        return cachedProducts;
    }

    // Perfis de Checklist Técnico Obrigatório por Família de Máquina
    const CHECKLIST_PROFILES = {
        PNEUMATICA_ENVASE: {
            id: 'PNEUMATICA_ENVASE',
            label: '💨 Máquina Pneumática / Envasadora & Dosadora',
            shortBadge: '💨 Pneumática / Envase',
            color: '#38bdf8',
            description: 'Equipamentos com atuadores/pistões pneumáticos (ex: linha DGF, DGF2, ABF, dosadoras pastosos/líquidos) que exigem rede de ar comprimido.',
            items: [
                {
                    id: 'ar_comprimido',
                    label: 'Infraestrutura de Ar Comprimido (Compressor no Cliente)',
                    critical: true,
                    type: 'select',
                    help: 'Obrigatório para funcionamento do cilindro pneumático (mínimo típico: 6 a 8 bar / vazão compatível). Equipamento NÃO acompanha compressor.',
                    options: [
                        { value: '', label: 'Selecione a situação validada com o cliente...' },
                        { value: 'POSSUI_COMPATIVEL', label: '✅ Cliente JÁ POSSUI compressor / linha de ar compatível (≥ 6 bar validado)', status: 'OK' },
                        { value: 'VAI_ADQUIRIR_CIENTE', label: '✅ Cliente CIENTE por escrito — adquirirá compressor compatível antes da entrega', status: 'OK' },
                        { value: 'NAO_POSSUI_BLOQUEAR', label: '❌ Cliente NÃO possui ar comprimido / Ainda não validado (TRAVAR PRÉ-NF)', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'tensao_eletrica',
                    label: 'Tensão Elétrica no Local de Instalação',
                    critical: true,
                    type: 'select',
                    help: 'Importante principalmente quando há funil com mixer/aquecimento ou painel eletrônico.',
                    options: [
                        { value: '', label: 'Selecione a tensão confirmada...' },
                        { value: '220V_MONO', label: '✅ 220V Monofásico confirmado', status: 'OK' },
                        { value: '110V_MONO', label: '✅ 110V / 127V Monofásico confirmado', status: 'OK' },
                        { value: '100_PNEUMATICA', label: '✅ 100% Pneumática (não requer tomada elétrica)', status: 'OK' },
                        { value: 'PENDENTE_TENSAO', label: '❌ Tensão ainda não confirmada com o cliente', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'produto_viscosidade',
                    label: 'Produto Envasado, Viscosidade, Temperatura e Particulados (Sementes/Pedaços)',
                    critical: true,
                    type: 'text',
                    placeholder: 'Ex: Molho de pimenta com sementes pequenas, envase a frio, faixa 200ml a 500ml (validado bico compatível).'
                },
                {
                    id: 'modo_alimentacao_succao',
                    label: 'Modo de Alimentação / Altura de Sucção',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Selecione o modo de abastecimento...' },
                        { value: 'FUNIL_PADRAO', label: '✅ Abastecimento direto no funil superior padrão da máquina', status: 'OK' },
                        { value: 'SUCCAO_VALIDADA', label: '✅ Sucção por mangueira / desnível (altura e viscosidade validadas tecnicamente)', status: 'OK' },
                        { value: 'FUNIL_AQUECIDO_MIXER', label: '✅ Funil com Mixer / Aquecimento especificado no pedido', status: 'OK' },
                        { value: 'SUCCAO_NAO_VALIDADA', label: '❌ Cliente pediu sucção especial ainda sem validação técnica', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'formalizacao_cliente',
                    label: 'Formalização Escrita na Proposta / Conversa com o Cliente',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Confirme a formalização...' },
                        { value: 'FORMALIZADO_OK', label: '✅ Requisitos técnicos constam na proposta aprovada / mensagem confirmada pelo cliente', status: 'OK' },
                        { value: 'NAO_FORMALIZADO', label: '❌ Falta formalizar ciência por escrito com o cliente', status: 'BLOCKING' }
                    ]
                }
            ]
        },
        ELETRICA_INDUSTRIAL_TERMICA: {
            id: 'ELETRICA_INDUSTRIAL_TERMICA',
            label: '⚡ Máquina Elétrica Industrial / Térmica (Túneis, Seladoras L, Empacotadoras)',
            shortBadge: '⚡ Industrial / Térmica',
            color: '#f59e0b',
            description: 'Equipamentos de maior carga elétrica/térmica (Túneis de Encolhimento, Seladoras em L BF/FQL, Empacotadoras FZL, Indução).',
            items: [
                {
                    id: 'rede_trifasica_tensao',
                    label: 'Tensão e Fase da Rede Elétrica do Cliente',
                    critical: true,
                    type: 'select',
                    help: 'Crítico: evitar envio de máquina 380V Trifásica para cliente 220V (ou vice-versa).',
                    options: [
                        { value: '', label: 'Selecione a rede confirmada...' },
                        { value: '220V_TRIFASICO', label: '✅ 220V Trifásico confirmado com cliente/eletricista', status: 'OK' },
                        { value: '380V_TRIFASICO', label: '✅ 380V Trifásico confirmado com cliente/eletricista', status: 'OK' },
                        { value: '220V_MONOFASICO', label: '✅ 220V Monofásico confirmado (compatível com o modelo vendido)', status: 'OK' },
                        { value: 'INCOMPATIVEL_OU_PENDENTE', label: '❌ Rede incompatível ou ainda não confirmada pelo cliente', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'potencia_disjuntor',
                    label: 'Potência Instalada (kW), Disjuntor e Cabeamento Dedicado',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Selecione...' },
                        { value: 'QUADRO_SUPORTA_OK', label: '✅ Cliente ciente da potência (kW/Amperagem) e possui quadro compatível', status: 'OK' },
                        { value: 'QUADRO_PENDENTE', label: '❌ Cliente ainda não validou carga elétrica / disjuntor', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'ar_comprimido_aux',
                    label: 'Necessidade de Ar Comprimido neste Modelo',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Selecione...' },
                        { value: 'NAO_UTILIZA_AR', label: '✅ Este modelo é 100% elétrico/mecânico (não utiliza ar comprimido)', status: 'OK' },
                        { value: 'USA_AR_E_CLIENTE_POSSUI', label: '✅ Modelo pneumático e cliente possui compressor compatível (≥ 6 bar)', status: 'OK' },
                        { value: 'USA_AR_E_CLIENTE_NAO_TEM', label: '❌ Modelo exige ar comprimido e cliente NÃO possui compressor', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'dimensoes_embalagem_filme',
                    label: 'Dimensões do Produto + Tipo/Largura de Filme (POF / PVC / PE / BOPP)',
                    critical: true,
                    type: 'text',
                    placeholder: 'Ex: Caixa 240x160x80mm, filme POF 19 micras dobrado 400mm — validado na boca do túnel.'
                },
                {
                    id: 'espaco_acesso_fisico',
                    label: 'Espaço Físico, Portas de Acesso e Descarregamento',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Selecione...' },
                        { value: 'ESPACO_VALIDADO', label: '✅ Dimensões da máquina e acesso/descarregamento conferidos com o cliente', status: 'OK' },
                        { value: 'ESPACO_PENDENTE', label: '❌ Risco físico / Acesso ainda não conferido', status: 'BLOCKING' }
                    ]
                }
            ]
        },
        AUTOMACAO_LINHA_PERSONNALITE: {
            id: 'AUTOMACAO_LINHA_PERSONNALITE',
            label: '🤖 Linha Automática / Personnalité / Encapsuladora / Rotuladora Auto',
            shortBadge: '🤖 Automação / Personnalité',
            color: '#a855f7',
            description: 'Equipamentos industriais de alta precisão (Rotuladoras ARLB, Encapsuladoras Fusion/NJP, Formadoras, Linhas Integradas).',
            items: [
                {
                    id: 'rede_eletrica_aterramento',
                    label: 'Tensão Industrial, Trifásico e Aterramento Estabilizado',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Selecione...' },
                        { value: 'REDE_220_TRI_ATERRADA', label: '✅ 220V Trifásico + Aterramento dedicado confirmados', status: 'OK' },
                        { value: 'REDE_380_TRI_ATERRADA', label: '✅ 380V Trifásico + Aterramento dedicado confirmados', status: 'OK' },
                        { value: 'REDE_220_MONO_ATERRADA', label: '✅ 220V Monofásico + Aterramento confirmados (compatível c/ máquina)', status: 'OK' },
                        { value: 'REDE_PENDENTE', label: '❌ Infraestrutura elétrica/aterramento pendente de validação', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'ar_comprimido_tratado',
                    label: 'Rede de Ar Comprimido Seco/Filtrado (Pressão bar & Vazão PCM)',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Selecione...' },
                        { value: 'AR_TRATADO_OK', label: '✅ Compressor + secador/filtro com vazão compatível confirmados no cliente', status: 'OK' },
                        { value: 'NAO_USA_AR', label: '✅ Equipamento não utiliza ar comprimido', status: 'OK' },
                        { value: 'AR_INSUFICIENTE_OU_AUSENTE', label: '❌ Cliente sem compressor/vazão suficiente (TRAVAR PRÉ-NF)', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'amostras_fisicas',
                    label: 'Amostras Físicas do Cliente (Frascos / Rótulos / Cápsulas / Embalagens)',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Selecione...' },
                        { value: 'AMOSTRAS_APROVADAS', label: '✅ Amostras recebidas/testadas ou gabarito técnico 100% aprovado', status: 'OK' },
                        { value: 'DISPENSA_TECNICA', label: '✅ Dispensado formalmente pela engenharia (produto padrão)', status: 'OK' },
                        { value: 'AGUARDANDO_AMOSTRAS', label: '❌ Pendente envio/teste de amostras críticas antes de liberar', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'cadencia_aplicacao',
                    label: 'Aplicação Exata, Formato da Embalagem e Cadência Acordada (un/min)',
                    critical: true,
                    type: 'text',
                    placeholder: 'Ex: Frasco cilíndrico PET 250ml, rótulo BOPP autoadesivo envolvente, meta 45 frascos/min.'
                },
                {
                    id: 'start_treinamento',
                    label: 'Modalidade de Start-up Técnico e Treinamento Alinhada',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Selecione...' },
                        { value: 'START_PRESENCIAL_ACORDADO', label: '✅ Start-up presencial previsto em proposta (custos/regras alinhados)', status: 'OK' },
                        { value: 'START_REMOTO_VIDEO', label: '✅ Start-up assistido remoto por vídeo alinhado com o cliente', status: 'OK' },
                        { value: 'START_NAO_ALINHADO', label: '❌ Expectativa de instalação/start não alinhada com o cliente', status: 'BLOCKING' }
                    ]
                }
            ]
        },
        PADRAO_SEMIAUTOMATICA: {
            id: 'PADRAO_SEMIAUTOMATICA',
            label: '🔧 Semiautomática Elétrica Padrão (Seladoras Contínuas, Datadores, Vácuo, Caixas)',
            shortBadge: '🔧 Semiautomática Padrão',
            color: '#10b981',
            description: 'Equipamentos elétricos semiautomáticos (FRD1000, Datadores MY380/HP, Seladoras a Vácuo DZ/VM, Fechadoras de Caixa FXJ).',
            items: [
                {
                    id: 'tensao_padrao',
                    label: 'Voltagem Confirmada para Separação Correta no Estoque',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Selecione a voltagem...' },
                        { value: '220V', label: '✅ 220V Monofásico confirmado', status: 'OK' },
                        { value: '110V', label: '✅ 110V / 127V Monofásico confirmado', status: 'OK' },
                        { value: '220V_TRI', label: '✅ 220V Trifásico confirmado', status: 'OK' },
                        { value: '380V_TRI', label: '✅ 380V Trifásico confirmado', status: 'OK' },
                        { value: 'NAO_CONFIRMADO', label: '❌ Voltagem não confirmada com o cliente', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'ar_comprimido_check',
                    label: 'Verificação Rápida: Este modelo exige Ar Comprimido?',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: 'NAO_EXIGE_AR', label: '✅ Não exige ar comprimido (100% elétrica)', status: 'OK' },
                        { value: 'EXIGE_E_POSSUI', label: '✅ Exige ar comprimido e cliente confirmou possuir compressor', status: 'OK' },
                        { value: 'EXIGE_E_NAO_POSSUI', label: '❌ Exige ar comprimido e cliente NÃO possui compressor', status: 'BLOCKING' }
                    ]
                },
                {
                    id: 'embalagem_aplicacao',
                    label: 'Tipo/Medida da Embalagem e Produto do Cliente',
                    critical: true,
                    type: 'text',
                    placeholder: 'Ex: Caixa de papelão 40x30x25cm até 18kg (1.000 caixas/dia), fita adesiva 48mm.'
                },
                {
                    id: 'ciencia_insumos',
                    label: 'Insumos / Consumíveis e Condições de Uso Orientados ao Cliente',
                    critical: true,
                    type: 'select',
                    options: [
                        { value: '', label: 'Selecione...' },
                        { value: 'ORIENTADO_OK', label: '✅ Cliente orientado sobre insumos e operação padrão do equipamento', status: 'OK' },
                        { value: 'PENDENTE_ORIENTACAO', label: '❌ Pendente orientar cliente sobre insumos/limitações', status: 'BLOCKING' }
                    ]
                }
            ]
        }
    };

    const BLOCK_CATEGORIES = [
        { code: 'INFRA_AR_COMPRIMIDO', label: '💨 Falta de Ar Comprimido / Compressor no Cliente', color: '#ef4444', defaultOwner: 'Comercial + Gerência (Vinícius) + Pós-Venda' },
        { code: 'INFRA_ELETRICA', label: '⚡ Divergência de Tensão / Rede Elétrica do Cliente', color: '#f97316', defaultOwner: 'Comercial + Cliente' },
        { code: 'PRODUTO_AMOSTRA', label: '🧪 Aguardando Amostra / Validação Técnica de Produto', color: '#a855f7', defaultOwner: 'Técnico / Engenharia + Comercial' },
        { code: 'DOC_COMERCIAL', label: '📄 Divergência Comercial / Proposta / CNPJ / Cláusula', color: '#eab308', defaultOwner: 'Back Office (Rafaela) + Vendedor' },
        { code: 'FINANCEIRO_CREDITO', label: '💰 Pendência Financeira / Pagamento / Liberação Crédito', color: '#ec4899', defaultOwner: 'Financeiro (Fernanda) + Comercial' },
        { code: 'ESTOQUE_FISICO', label: '📦 Indisponibilidade / Divergência de Voltagem ou Peça no Estoque', color: '#06b6d4', defaultOwner: 'Estoque (Márcio) + Compras' }
    ];

    const STAGES = [
        { stage: 1, key: 'COMERCIAL', title: '1. Venda & Checklist Técnico', ownerRole: 'COMERCIAL', ownerLabel: 'Consultor Comercial', color: '#38bdf8', sla: 'No fechamento' },
        { stage: 2, key: 'BACKOFFICE', title: '2. Conferência & Trava Pré-NF', ownerRole: 'BACKOFFICE', ownerLabel: 'Back Office (Rafaela)', color: '#a855f7', sla: 'Até 4h úteis' },
        { stage: 3, key: 'FINANCEIRO', title: '3. Faturamento & Financeiro', ownerRole: 'FINANCEIRO', ownerLabel: 'Financeiro (Fernanda)', color: '#f59e0b', sla: 'Até 4h úteis' },
        { stage: 4, key: 'ESTOQUE', title: '4. Separação & Expedição', ownerRole: 'ESTOQUE', ownerLabel: 'Estoque / Oficina (Márcio)', color: '#10b981', sla: '24h a 48h' },
        { stage: 5, key: 'POSVENDA', title: '5. Entrega & Start Técnico', ownerRole: 'POSVENDA', ownerLabel: 'Pós-Venda (Patrícia / Raiane)', color: '#ec4899', sla: 'Acompanhamento' }
    ];

    const OFFICIAL_SELLERS = [
        { name: 'Beatriz Ribeiro', email: 'vendas7@tecfag.com.br', division: 'Máquinas' },
        { name: 'Denise Gomes', email: 'vendas16@tecfag.com.br', division: 'Máquinas' },
        { name: 'Victor Goes', email: 'vendas12@tecfag.com.br', division: 'Máquinas' },
        { name: 'Evelyn Silveira', email: 'vendas22@tecfag.com.br', division: 'Máquinas' },
        { name: 'Melissa Gomes', email: 'vendas3@tecfag.com.br', division: 'Máquinas' },
        { name: 'Diana Vieira', email: 'vendas14@tecfag.com.br', division: 'Personnalité' },
        { name: 'Adriano Ordonho', email: 'vendas20@tecfag.com.br', division: 'Personnalité' },
        { name: 'Lucas Rosenvaldo', email: 'vendas19@tecfag.com.br', division: 'Personnalité' },
        { name: 'Marcelo Nardeli', email: 'vendas17@tecfag.com.br', division: 'Personnalité' },
        { name: 'Jhordan Rueda', email: 'vendas4@tecfag.com.br', division: 'Personnalité' },
        { name: 'Denis Menezes', email: 'vendas1@tecfag.com.br', division: 'Personnalité' },
        { name: 'Pamela Titato', email: 'vendas8@tecfag.com.br', division: 'Personnalité' },
        { name: 'Déborah Rayane', email: 'vendas15@tecfag.com.br', division: 'Comercial' },
        { name: 'Keicy Cardoso', email: 'vendas21@tecfag.com.br', division: 'Comercial' },
        { name: 'Guilherme Bertola', email: 'vendas18@tecfag.com.br', division: 'Peças/Máquinas' },
        { name: 'Vinicius Vidotti (Gerente Comercial)', email: 'vendas9@tecfag.com.br', division: 'Gerência' }
    ];

    function detectProfileFromProduct(sku, name, group) {
        const s = String(sku || '').toUpperCase().trim();
        const text = `${s} ${String(name || '')} ${String(group || '')}`.toUpperCase();

        const isSparePart = s.startsWith('PAAC') || s.startsWith('PAPC') ||
            /(FITA TEFLON|CINTO TEFLON|RESISTENCIA|CORREIA DENTADA|ACRILICO|MOLA DO|MANIPULO|CARCACA|AMORTECEDOR)/.test(text);

        let profileId = 'PADRAO_SEMIAUTOMATICA';
        if (/(DGF|ENVASAD|ENV\.\s*SEMI|DOSAD|PISTAO|PNEUMAT|\bABF|ENCHIMENTO DE LIQUID|PASTOS)/.test(text)) {
            profileId = 'PNEUMATICA_ENVASE';
        } else if (/(ENCAPSUL|FUSION|NJP|ROTULAD|ARLB|ACLB|LINHA AUTOMATICA|ENCARTUCH|BZH|PALET|ROBO|PERSONNALIT)/.test(text)) {
            profileId = 'AUTOMACAO_LINHA_PERSONNALITE';
        } else if (/(TUNEL|ECOLHIMENTO|ENCOLHIMENTO|BF650|BF850|FQL|EMPACOTAD|EMP\.\s*AUTOM|FZL|INDUCAO|FL2000|TERMOFORM)/.test(text)) {
            profileId = 'ELETRICA_INDUSTRIAL_TERMICA';
        }

        return {
            profileId,
            isSparePart,
            eligibilityTag: isSparePart ? 'ISENTO_PECA_INSUMO' : 'ELEGIVEL_CHECKLIST_5_ETAPAS'
        };
    }

    function evaluateChecklistHealth(profileId, checklistAnswers) {
        const profile = CHECKLIST_PROFILES[profileId] || CHECKLIST_PROFILES.PADRAO_SEMIAUTOMATICA;
        const answers = (checklistAnswers && typeof checklistAnswers === 'object') ? checklistAnswers : {};

        let totalMandatory = 0;
        let answeredOk = 0;
        let blockingItems = [];
        let missingItems = [];

        for (const item of profile.items) {
            if (!item.critical) continue;
            totalMandatory++;
            const val = String(answers[item.id] || '').trim();
            if (!val) {
                missingItems.push(item.label);
                continue;
            }
            if (item.type === 'select' && Array.isArray(item.options)) {
                const opt = item.options.find((o) => o.value === val);
                if (!opt || !opt.value) {
                    missingItems.push(item.label);
                } else if (opt.status === 'BLOCKING') {
                    blockingItems.push({ id: item.id, label: item.label, answerLabel: opt.label });
                } else {
                    answeredOk++;
                }
            } else {
                if (val.length < 3) {
                    missingItems.push(item.label);
                } else {
                    answeredOk++;
                }
            }
        }

        let status = 'INCOMPLETE';
        if (blockingItems.length > 0) {
            status = 'HAS_INCOMPATIBILITY';
        } else if (missingItems.length === 0 && answeredOk === totalMandatory) {
            status = 'COMPLETE_OK';
        }

        return {
            status,
            totalMandatory,
            answeredOk,
            blockingItems,
            missingItems,
            percent: totalMandatory > 0 ? Math.round((answeredOk / totalMandatory) * 100) : 100
        };
    }

    // Conexão SQLite Isolada
    const testDb = new sqlite3.Database(TEST_DB_PATH, (err) => {
        if (err) {
            console.error('[CHECKLIST TESTE DB] Erro ao abrir tecfag_checklist_teste.db:', err.message);
        } else {
            try { testDb.configure('busyTimeout', 8000); } catch (e) {}
            console.log(`[CHECKLIST TESTE DB] Conectado ao banco piloto isolado: ${TEST_DB_PATH}`);
            initTestDatabase();
        }
    });

    const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
        testDb.run(sql, params, function (err) {
            err ? reject(err) : resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
    const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
        testDb.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
    });
    const dbAll = (sql, params = []) => new Promise((resolve, reject) => {
        testDb.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });

    async function initTestDatabase() {
        try {
            await dbRun('PRAGMA journal_mode = WAL');
            await dbRun('PRAGMA foreign_keys = ON');

            await dbRun(`CREATE TABLE IF NOT EXISTS checklist_test_orders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                card_code TEXT NOT NULL UNIQUE,
                erp_order_number TEXT DEFAULT '',
                proposta_next TEXT DEFAULT '',
                client_name TEXT NOT NULL,
                client_cnpj TEXT DEFAULT '',
                client_contact_name TEXT DEFAULT '',
                client_contact_phone TEXT DEFAULT '',
                client_city_uf TEXT DEFAULT '',
                seller_name TEXT DEFAULT '',
                seller_email TEXT DEFAULT '',
                order_value_brl REAL DEFAULT 0,
                payment_terms TEXT DEFAULT '',
                machine_sku TEXT DEFAULT '',
                machine_name TEXT NOT NULL,
                machine_qty INTEGER DEFAULT 1,
                checklist_profile TEXT NOT NULL DEFAULT 'PNEUMATICA_ENVASE',
                checklist_json TEXT NOT NULL DEFAULT '{}',
                checklist_notes TEXT DEFAULT '',
                stage INTEGER NOT NULL DEFAULT 1,
                is_completed INTEGER NOT NULL DEFAULT 0,
                is_blocked INTEGER NOT NULL DEFAULT 0,
                block_category TEXT DEFAULT '',
                block_reason TEXT DEFAULT '',
                block_action_owner TEXT DEFAULT '',
                blocked_by TEXT DEFAULT '',
                blocked_at TEXT DEFAULT '',
                backoffice_approved INTEGER NOT NULL DEFAULT 0,
                backoffice_approved_by TEXT DEFAULT '',
                backoffice_approved_at TEXT DEFAULT '',
                nf_number TEXT DEFAULT '',
                nf_date TEXT DEFAULT '',
                payment_cleared INTEGER NOT NULL DEFAULT 0,
                finance_approved_by TEXT DEFAULT '',
                finance_approved_at TEXT DEFAULT '',
                requires_workshop_sat INTEGER NOT NULL DEFAULT 0,
                serial_number TEXT DEFAULT '',
                physical_voltage_checked INTEGER NOT NULL DEFAULT 0,
                manual_checklist_packed INTEGER NOT NULL DEFAULT 0,
                carrier_name TEXT DEFAULT '',
                dispatch_date TEXT DEFAULT '',
                stock_approved_by TEXT DEFAULT '',
                stock_approved_at TEXT DEFAULT '',
                pre_install_sent INTEGER NOT NULL DEFAULT 0,
                delivery_confirmed INTEGER NOT NULL DEFAULT 0,
                startup_completed INTEGER NOT NULL DEFAULT 0,
                startup_tech_name TEXT DEFAULT '',
                posvenda_notes TEXT DEFAULT '',
                timeline_json TEXT NOT NULL DEFAULT '[]',
                danfe_filename TEXT DEFAULT '',
                danfe_original_name TEXT DEFAULT '',
                danfe_access_key TEXT DEFAULT '',
                danfe_total_brl REAL DEFAULT 0,
                danfe_audit_json TEXT DEFAULT '{}',
                danfe_mismatch_justification TEXT DEFAULT '',
                completed_at TEXT DEFAULT '',
                is_demo INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )`);

            // Migrações leves retrocompatíveis caso a tabela já exista no Render
            const alterCols = [
                `ALTER TABLE checklist_test_orders ADD COLUMN danfe_filename TEXT DEFAULT ''`,
                `ALTER TABLE checklist_test_orders ADD COLUMN danfe_original_name TEXT DEFAULT ''`,
                `ALTER TABLE checklist_test_orders ADD COLUMN danfe_access_key TEXT DEFAULT ''`,
                `ALTER TABLE checklist_test_orders ADD COLUMN danfe_total_brl REAL DEFAULT 0`,
                `ALTER TABLE checklist_test_orders ADD COLUMN danfe_audit_json TEXT DEFAULT '{}'`,
                `ALTER TABLE checklist_test_orders ADD COLUMN danfe_mismatch_justification TEXT DEFAULT ''`,
                `ALTER TABLE checklist_test_orders ADD COLUMN completed_at TEXT DEFAULT ''`
            ];
            for (const sql of alterCols) {
                try { await dbRun(sql); } catch (e) {}
            }

            await dbRun(`CREATE TABLE IF NOT EXISTS checklist_pilot_settings (
                setting_key TEXT PRIMARY KEY,
                setting_value TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )`);

            const seedFlag = await dbGet(`SELECT setting_value FROM checklist_pilot_settings WHERE setting_key = 'initial_demo_seeded_v2'`);
            if (!seedFlag) {
                const existingCount = await dbGet(`SELECT COUNT(*) AS cnt FROM checklist_test_orders WHERE is_completed = 1`);
                if (!existingCount || existingCount.cnt === 0) {
                    await seedCompletedArchiveDemo();
                }
                const anyRows = await dbGet(`SELECT COUNT(*) AS cnt FROM checklist_test_orders`);
                if (!anyRows || anyRows.cnt <= 1) {
                    await seedDemoScenarios();
                }
                await dbRun(
                    `INSERT OR REPLACE INTO checklist_pilot_settings (setting_key, setting_value, updated_at) VALUES ('initial_demo_seeded_v2', '1', ?)`,
                    [new Date().toISOString()]
                );
            }
        } catch (err) {
            console.error('[CHECKLIST TESTE DB] Erro ao inicializar tabelas:', err.message);
        }
    }

    async function seedDemoScenarios() {
        const now = new Date();
        const iso = (offsetHours) => new Date(now.getTime() + offsetHours * 3600 * 1000).toISOString();

        await dbRun(`DELETE FROM checklist_test_orders WHERE is_demo = 1 OR card_code IN ('CHK-PILOTO-001', 'CHK-PILOTO-002', 'CHK-PILOTO-003', 'CHK-PILOTO-004')`);

        // CENÁRIO 1: O caso real simulado da D FAZENDA ALIMENTOS (DGF 500) — Retido ANTES da NF na Etapa 2!
        const demo1Checklist = {
            ar_comprimido: 'NAO_POSSUI_BLOQUEAR',
            tensao_eletrica: '220V_MONO',
            produto_viscosidade: 'Molho de pimenta com sementes e condimentos (envase 200ml a 500ml)',
            modo_alimentacao_succao: 'SUCCAO_VALIDADA',
            formalizacao_cliente: 'NAO_FORMALIZADO'
        };
        const demo1Timeline = [
            {
                at: iso(-28),
                actor: 'Denise Gomes',
                role: 'Comercial',
                type: 'CREATED',
                text: 'Pedido 0088871 enviado para passagem de bastão (Envasadora Semiautomática DGF 500 — PAMQLQAU003).'
            },
            {
                at: iso(-24),
                actor: 'Rafaela Lima (Simulação)',
                role: 'Back Office',
                type: 'BLOCKED',
                category: '💨 Falta de Ar Comprimido / Compressor no Cliente',
                text: 'TRAVA PRÉ-NF ACIONADA: Equipamento DGF 500 é pneumático (exige compressor mín. 6 bar) e requisito de ar comprimido não foi confirmado com o cliente. Faturamento suspenso preventivamente. Acionados: Vendedor + Vinícius Vidotti (Gerência Comercial) + Pós-Venda.'
            }
        ];

        await dbRun(`INSERT INTO checklist_test_orders (
            card_code, erp_order_number, proposta_next, client_name, client_cnpj,
            client_contact_name, client_contact_phone, client_city_uf,
            seller_name, seller_email, order_value_brl, payment_terms,
            machine_sku, machine_name, machine_qty, checklist_profile, checklist_json, checklist_notes,
            stage, is_completed, is_blocked, block_category, block_reason, block_action_owner, blocked_by, blocked_at,
            timeline_json, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, 1, ?, ?)`, [
            'CHK-PILOTO-001',
            '0088871',
            '0025890',
            'D FAZENDA ALIMENTOS LTDA',
            '36.550.453/0001-39',
            'Luís Otávio Cussolim Fuliaro',
            '(19) 99591-8886',
            'SP',
            'Denise Gomes',
            'vendas16@tecfag.com.br',
            7260.13,
            'Entrada + Boletos Aprovados',
            'PAMQLQAU003',
            'Envasadora Semiautomática de Líquidos Pastosos (50-500 ml) - DGF500',
            1,
            'PNEUMATICA_ENVASE',
            JSON.stringify(demo1Checklist),
            'Cláusula aprovada p/ sucção a 1 metro de altura e produto com sementes; pendente confirmação de aquisição do compressor pelo cliente.',
            2,
            'INFRA_AR_COMPRIMIDO',
            'DGF 500 exige ar comprimido (6 bar) e cliente informou não possuir compressor instalado. Nota Fiscal travada preventivamente até alinhamento Comercial + Pós-Venda com o cliente.',
            'Comercial (Vinícius Vidotti / Denise) + Pós-Venda (Patrícia)',
            'Rafaela Lima (Back Office)',
            iso(-24),
            JSON.stringify(demo1Timeline),
            iso(-28),
            iso(-2)
        ]);

        // CENÁRIO 2: Máquina Industrial Trifásica 100% Validada nas Etapas 1 e 2 -> Pronta p/ Fernanda Faturar (Etapa 3)
        const demo2Checklist = {
            rede_trifasica_tensao: '380V_TRIFASICO',
            potencia_disjuntor: 'QUADRO_SUPORTA_OK',
            ar_comprimido_aux: 'USA_AR_E_CLIENTE_POSSUI',
            dimensoes_embalagem_filme: 'Frascos químicos em bandeja 320x220x160mm, filme termoencolhível PE/POF validado.',
            espaco_acesso_fisico: 'ESPACO_VALIDADO'
        };
        const demo2Timeline = [
            {
                at: iso(-18),
                actor: 'Beatriz Ribeiro',
                role: 'Comercial',
                type: 'STAGE',
                text: 'Checklist Técnico Industrial 100% preenchido e assinado (Rede 380V Trifásica + Compressor 8 bar confirmados).'
            },
            {
                at: iso(-6),
                actor: 'Rafaela Lima (Simulação)',
                role: 'Back Office',
                type: 'APPROVED',
                text: 'Documentação comercial, CNPJ, proposta 0025825 e pré-requisitos técnicos conferidos. Liberado para Faturamento (Financeiro).'
            }
        ];

        await dbRun(`INSERT INTO checklist_test_orders (
            card_code, erp_order_number, proposta_next, client_name, client_cnpj,
            client_contact_name, client_contact_phone, client_city_uf,
            seller_name, seller_email, order_value_brl, payment_terms,
            machine_sku, machine_name, machine_qty, checklist_profile, checklist_json, checklist_notes,
            stage, is_completed, is_blocked,
            backoffice_approved, backoffice_approved_by, backoffice_approved_at,
            requires_workshop_sat,
            timeline_json, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 3, 0, 0, 1, ?, ?, 1, ?, 1, ?, ?)`, [
            'CHK-PILOTO-002',
            '0089104',
            '0025825',
            'QUIMI VIDA QUIMICOS COMERCIAL LTDA',
            '36.128.331/0001-59',
            'Eng. Marcos Renato',
            '(11) 98412-3300',
            'Guarulhos / SP',
            'Beatriz Ribeiro',
            'vendas7@tecfag.com.br',
            56318.40,
            '30% Sinal Pago + 4x Boleto',
            'PAMQSLTU009',
            'Conjunto Seladora L Automática BF650 + Túnel de Encolhimento',
            1,
            'ELETRICA_INDUSTRIAL_TERMICA',
            JSON.stringify(demo2Checklist),
            'Requer conferência de configuração 380V Trifásico na bancada da oficina antes de embalar.',
            'Rafaela Lima',
            iso(-6),
            JSON.stringify(demo2Timeline),
            iso(-18),
            iso(-5)
        ]);

        // CENÁRIO 3: Já Faturado (NF Emitida após Checklist OK) -> Na Etapa 4 (Estoque / Márcio) p/ Separação e Série
        const demo3Checklist = {
            tensao_padrao: '220V',
            ar_comprimido_check: 'NAO_EXIGE_AR',
            embalagem_aplicacao: 'Caixas de papelão 42x32x28cm (aprox. 1.000 caixas/dia), fita BOPP 48mm.',
            ciencia_insumos: 'ORIENTADO_OK'
        };
        const demo3Timeline = [
            {
                at: iso(-30),
                actor: 'Beatriz Ribeiro',
                role: 'Comercial',
                type: 'STAGE',
                text: 'Checklist concluído sem restrições (220V Monofásico, 100% elétrica).'
            },
            {
                at: iso(-22),
                actor: 'Rafaela Lima (Simulação)',
                role: 'Back Office',
                type: 'APPROVED',
                text: 'Conferência Pré-NF aprovada.'
            },
            {
                at: iso(-10),
                actor: 'Fernanda (Simulação)',
                role: 'Financeiro',
                type: 'APPROVED',
                text: 'NF 0079612 emitida e pagamento confirmado. Liberado para Estoque (Márcio) separar e expedir.'
            }
        ];

        await dbRun(`INSERT INTO checklist_test_orders (
            card_code, erp_order_number, proposta_next, client_name, client_cnpj,
            client_contact_name, client_contact_phone, client_city_uf,
            seller_name, seller_email, order_value_brl, payment_terms,
            machine_sku, machine_name, machine_qty, checklist_profile, checklist_json, checklist_notes,
            stage, is_completed, is_blocked,
            backoffice_approved, backoffice_approved_by, backoffice_approved_at,
            nf_number, nf_date, payment_cleared, finance_approved_by, finance_approved_at,
            timeline_json, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 4, 0, 0, 1, ?, ?, ?, ?, 1, ?, ?, ?, 1, ?, ?)`, [
            'CHK-PILOTO-003',
            '0089210',
            '0026011',
            'COOPERATIVA DOS PRODUTORES RURAIS DO PRATA LTDA',
            '18.421.990/0001-71',
            'Tatiana Rosa',
            '(34) 99977-0970',
            'Prata / MG',
            'Beatriz Ribeiro',
            'vendas7@tecfag.com.br',
            12723.68,
            'À Vista PIX Confirmado',
            'PAMQFCAU001',
            'Seladora Semiautomática de Caixas - FXJ6050',
            1,
            'PADRAO_SEMIAUTOMATICA',
            JSON.stringify(demo3Checklist),
            'Cliente já possui outra fechadora Tecfag; confirmar adesivo 220V antes do despacho.',
            'Rafaela Lima',
            iso(-22),
            '0079612',
            now.toISOString().slice(0, 10),
            'Fernanda Cristina',
            iso(-10),
            JSON.stringify(demo3Timeline),
            iso(-30),
            iso(-3)
        ]);

        await seedCompletedArchiveDemo();
    }

    async function seedCompletedArchiveDemo() {
        const now = new Date();
        const iso = (offsetHours) => new Date(now.getTime() + offsetHours * 3600 * 1000).toISOString();
        await dbRun(`DELETE FROM checklist_test_orders WHERE card_code = 'CHK-PILOTO-004'`);

        const demo4Checklist = {
            tensao_padrao: '220V',
            ar_comprimido_check: 'NAO_EXIGE_AR',
            embalagem_aplicacao: 'Sachês laminados de queijo ralado 50g e 100g (selagem horizontal contínua c/ datador).',
            ciencia_insumos: 'ORIENTADO_OK'
        };
        const demo4Timeline = [
            { at: iso(-96), actor: 'Evelyn Silveira', role: 'Comercial', type: 'STAGE', text: 'Checklist Técnico 100% validado (220V Monofásico).' },
            { at: iso(-88), actor: 'Rafaela Lima (Simulação)', role: 'Back Office', type: 'APPROVED', text: 'Validação Pré-NF aprovada.' },
            { at: iso(-76), actor: 'Fernanda (Simulação)', role: 'Financeiro', type: 'APPROVED', text: 'DANFE NF 0079488 anexada, auditada (CNPJ e SKU conferidos) e liberada ao Estoque.' },
            { at: iso(-60), actor: 'Márcio Floriano (Simulação)', role: 'Estoque', type: 'APPROVED', text: 'Máquina N/S SN-FRD1000-2026-442 conferida em 220V e expedida via Braspress.' },
            { at: iso(-24), actor: 'Raiane (Simulação)', role: 'Pós-Venda', type: 'COMPLETED', text: '🏁 Entrega confirmada e Start Técnico por vídeo concluído com sucesso. Card arquivado automaticamente no Histórico de Concluídos.' }
        ];

        await dbRun(`INSERT INTO checklist_test_orders (
            card_code, erp_order_number, proposta_next, client_name, client_cnpj,
            client_contact_name, client_contact_phone, client_city_uf,
            seller_name, seller_email, order_value_brl, payment_terms,
            machine_sku, machine_name, machine_qty, checklist_profile, checklist_json, checklist_notes,
            stage, is_completed, completed_at, is_blocked,
            backoffice_approved, backoffice_approved_by, backoffice_approved_at,
            nf_number, nf_date, payment_cleared, finance_approved_by, finance_approved_at,
            serial_number, physical_voltage_checked, manual_checklist_packed, carrier_name, dispatch_date, stock_approved_by, stock_approved_at,
            pre_install_sent, delivery_confirmed, startup_completed, startup_tech_name,
            timeline_json, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 5, 1, ?, 0, 1, ?, ?, ?, ?, 1, ?, ?, ?, 1, 1, ?, ?, ?, ?, 1, 1, 1, ?, ?, 1, ?, ?)`, [
            'CHK-PILOTO-004',
            '0088990',
            '0025710',
            'LATICINIOS SERRA DOURADA LTDA',
            '24.618.440/0001-12',
            ' Rodrigo Almeida',
            '(35) 99811-4420',
            'Pouso Alegre / MG',
            'Evelyn Silveira',
            'vendas22@tecfag.com.br',
            4680.00,
            'PIX Confirmado',
            'PAMQSLAU004',
            'Seladora Automática Contínua Inox com Datador - FRD1000',
            1,
            'PADRAO_SEMIAUTOMATICA',
            JSON.stringify(demo4Checklist),
            'Exemplo de pedido concluído que saiu automaticamente da Coluna 5 para não acumular cards no quadro operacional.',
            iso(-24),
            'Rafaela Lima',
            iso(-88),
            '0079488',
            iso(-76).slice(0, 10),
            'Fernanda Cristina',
            iso(-76),
            'SN-FRD1000-2026-442',
            'Braspress',
            iso(-60).slice(0, 10),
            'Márcio Floriano',
            iso(-60),
            'Raiane (Start remoto concluído)',
            JSON.stringify(demo4Timeline),
            iso(-96),
            iso(-24)
        ]);
    }

    // ==========================================
    // MOTOR DE LEITURA DE DANFE (XML / PDF + IA) & AUDITORIA CRUZADA
    // ==========================================
    function digitsOnly(str) {
        return String(str || '').replace(/\D/g, '');
    }

    function formatCnpjCpf(digits) {
        const d = digitsOnly(digits);
        if (d.length === 14) {
            return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12, 14)}`;
        }
        if (d.length === 11) {
            return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9, 11)}`;
        }
        return String(digits || '');
    }

    function parseXmlTag(xmlChunk, tag) {
        const m = String(xmlChunk || '').match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
        return m ? m[1].trim() : '';
    }

    function parseDanfeXml(xmlText) {
        const accessKeyMatch = xmlText.match(/<chNFe>(\d{44})<\/chNFe>/i) || xmlText.match(/Id=["']NFe(\d{44})["']/i);
        const access_key = accessKeyMatch ? accessKeyMatch[1] : '';
        const ideBlock = parseXmlTag(xmlText, 'ide') || xmlText;
        const destBlock = parseXmlTag(xmlText, 'dest');
        const transpBlock = parseXmlTag(xmlText, 'transp');
        const totalBlock = parseXmlTag(xmlText, 'ICMSTot');

        const rawNnf = parseXmlTag(ideBlock, 'nNF');
        const dhEmi = parseXmlTag(ideBlock, 'dhEmi') || parseXmlTag(ideBlock, 'dEmi');
        const destCnpj = parseXmlTag(destBlock, 'CNPJ') || parseXmlTag(destBlock, 'CPF');
        const destName = parseXmlTag(destBlock, 'xNome');
        const destMun = parseXmlTag(destBlock, 'xMun');
        const destUf = parseXmlTag(destBlock, 'UF');
        const carrierName = parseXmlTag(parseXmlTag(transpBlock, 'transporta'), 'xNome');
        const vNF = parseFloat(parseXmlTag(totalBlock, 'vNF') || '0') || 0;

        const items = [];
        const detRegex = /<det\b[^>]*>([\s\S]*?)<\/det>/gi;
        let detMatch;
        while ((detMatch = detRegex.exec(xmlText)) !== null) {
            const prod = parseXmlTag(detMatch[1], 'prod');
            if (!prod) continue;
            items.push({
                code: parseXmlTag(prod, 'cProd'),
                description: parseXmlTag(prod, 'xProd'),
                qty: parseFloat(parseXmlTag(prod, 'qCom') || '1') || 1,
                unit_price: parseFloat(parseXmlTag(prod, 'vUnCom') || '0') || 0
            });
        }

        return {
            source: 'XML_NFE',
            nf_number: rawNnf ? rawNnf.padStart(6, '0') : (access_key ? access_key.slice(25, 34).replace(/^0+/, '').padStart(6, '0') : ''),
            nf_date: dhEmi ? dhEmi.slice(0, 10) : '',
            access_key,
            recipient_name: destName,
            recipient_cnpj: formatCnpjCpf(destCnpj),
            recipient_city_uf: [destMun, destUf].filter(Boolean).join(' / '),
            total_value_brl: vNF,
            carrier_name: carrierName,
            items
        };
    }

    function parseDanfePdfDeterministic(rawText) {
        const text = String(rawText || '');
        // 1. Tenta localizar Chave de Acesso de 44 dígitos (contínua ou separada em blocos de 4)
        let access_key = '';
        const keySpacedMatch = text.match(/(?:\b\d{4}[\s.-]+){10}\d{4}\b/);
        if (keySpacedMatch) {
            const cand = digitsOnly(keySpacedMatch[0]);
            if (cand.length === 44) access_key = cand;
        }
        if (!access_key) {
            const keyContig = text.match(/\b(\d{44})\b/);
            if (keyContig) access_key = keyContig[1];
        }

        let issuerCnpjDigits = access_key ? access_key.slice(6, 20) : '';
        let nf_number = '';
        if (access_key) {
            const nFromKey = access_key.slice(25, 34).replace(/^0+/, '');
            if (nFromKey) nf_number = nFromKey.padStart(6, '0');
        }
        if (!nf_number) {
            const nfMatch = text.match(/N[º°o.]\s*[:.]?\s*0*([\d.]{3,11})/i);
            if (nfMatch) {
                const d = digitsOnly(nfMatch[1]);
                if (d) nf_number = d.padStart(6, '0');
            }
        }

        // 2. CNPJs / CPFs no documento (ignorando o CNPJ do Emitente da própria Tecfag extraído da chave!)
        const docRegex = /\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b|\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g;
        const foundDocs = [];
        let m;
        while ((m = docRegex.exec(text)) !== null) {
            const d = digitsOnly(m[0]);
            if (!foundDocs.includes(d)) foundDocs.push(d);
        }
        if (!issuerCnpjDigits && foundDocs.length > 1) {
            issuerCnpjDigits = foundDocs[0];
        }
        const recipientDocDigits = foundDocs.find((d) => d !== issuerCnpjDigits) || '';

        // 3. Data de emissão DD/MM/YYYY
        let nf_date = '';
        const dateMatch = text.match(/\b(0[1-9]|[12]\d|3[01])\/(0[1-9]|1[0-2])\/(202\d)\b/);
        if (dateMatch) {
            nf_date = `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`;
        }

        // 4. SKUs padrão Tecfag (PAMQ*, PAAC*, PAPC*)
        const skuMatches = [...new Set((text.toUpperCase().match(/\bPA(?:MQ|AC|PC)[A-Z0-9]{4,10}\b/g) || []))];
        const items = skuMatches.map((sku) => {
            const lineRegex = new RegExp(`${sku}[^\\n\\r]{0,95}`, 'i');
            const lm = text.match(lineRegex);
            return {
                code: sku,
                description: lm ? lm[0].trim() : sku,
                qty: 1,
                unit_price: 0
            };
        });

        return {
            source: 'PDF_TEXT',
            nf_number,
            nf_date,
            access_key,
            recipient_name: '',
            recipient_cnpj: formatCnpjCpf(recipientDocDigits),
            recipient_city_uf: '',
            total_value_brl: 0,
            carrier_name: '',
            items
        };
    }

    async function extractDanfeWithGemini(pdfBuffer, rawTextHint) {
        const apiKey = (process.env.GEMINI_API_KEY || '').trim();
        if (!apiKey) return null;
        try {
            const modelName = process.env.GEMINI_MODEL || 'gemini-flash-latest';
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
            const prompt = `Extraia com precisão os dados desta Nota Fiscal / DANFE brasileira. Retorne ESTRITAMENTE um JSON válido com estas chaves:
{
  "nf_number": "número da NF (ex: 0079554)",
  "nf_date": "YYYY-MM-DD",
  "access_key": "44 dígitos da chave de acesso sem espaços",
  "recipient_name": "Razão Social / Nome do Destinatário (NÃO confunda com o Emitente Tecfag)",
  "recipient_cnpj": "CNPJ ou CPF do Destinatário formatado",
  "recipient_city_uf": "Cidade / UF do Destinatário",
  "total_value_brl": 0.00,
  "carrier_name": "Nome da Transportadora (se constar)",
  "items": [
    { "code": "código/SKU do produto", "description": "descrição completa do produto na NF", "qty": 1, "unit_price": 0.00 }
  ]
}`;
            const parts = [{ text: prompt }];
            if (pdfBuffer && pdfBuffer.length < 8 * 1024 * 1024) {
                parts.push({
                    inlineData: {
                        mimeType: 'application/pdf',
                        data: pdfBuffer.toString('base64')
                    }
                });
            } else if (rawTextHint) {
                parts.push({ text: `Texto extraído da DANFE:\n${rawTextHint.slice(0, 18000)}` });
            }

            const resp = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts }],
                    generationConfig: { responseMimeType: 'application/json' }
                })
            });
            if (!resp.ok) return null;
            const data = await resp.json();
            const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
            if (!rawJson) return null;
            const cleaned = rawJson.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
            return JSON.parse(cleaned);
        } catch (err) {
            console.error('[CHECKLIST DANFE AI] Falha opcional Gemini (usando parser determinístico):', err.message);
            return null;
        }
    }

    async function extractDanfeData(buffer, originalName) {
        const lower = String(originalName || '').toLowerCase();
        const asUtf8 = buffer.toString('utf8');
        if (lower.endsWith('.xml') || asUtf8.trim().startsWith('<?xml') || asUtf8.includes('<nfeProc') || asUtf8.includes('<NFe')) {
            return parseDanfeXml(asUtf8);
        }

        let pdfText = '';
        if (pdfParse) {
            try {
                const parsed = await pdfParse(buffer);
                pdfText = parsed && parsed.text ? parsed.text : '';
            } catch (e) {}
        }

        const det = parseDanfePdfDeterministic(pdfText);
        const ai = await extractDanfeWithGemini(buffer, pdfText);

        if (!ai) return det;

        const aiKey = digitsOnly(ai.access_key);
        const finalKey = (det.access_key && det.access_key.length === 44)
            ? det.access_key
            : (aiKey.length === 44 ? aiKey : '');

        let finalNf = det.nf_number || digitsOnly(ai.nf_number);
        if (finalKey.length === 44) {
            const keyNf = finalKey.slice(25, 34).replace(/^0+/, '');
            if (keyNf) finalNf = keyNf.padStart(6, '0');
        }

        return {
            source: 'PDF_HYBRID_AI',
            nf_number: finalNf || '',
            nf_date: ai.nf_date || det.nf_date || '',
            access_key: finalKey,
            recipient_name: String(ai.recipient_name || det.recipient_name || '').trim(),
            recipient_cnpj: formatCnpjCpf(ai.recipient_cnpj || det.recipient_cnpj),
            recipient_city_uf: String(ai.recipient_city_uf || det.recipient_city_uf || '').trim(),
            total_value_brl: Number(ai.total_value_brl) || det.total_value_brl || 0,
            carrier_name: String(ai.carrier_name || det.carrier_name || '').trim(),
            items: (Array.isArray(ai.items) && ai.items.length > 0) ? ai.items : det.items
        };
    }

    function detectExpectedVoltageFromChecklist(checklistObj) {
        const vals = Object.values(checklistObj || {}).join(' ').toUpperCase();
        if (vals.includes('380V')) return '380V';
        if (vals.includes('110V') || vals.includes('127V')) return '110V';
        if (vals.includes('220V')) return '220V';
        return '';
    }

    function auditDanfeAgainstOrder(order, extracted) {
        const expectedDoc = digitsOnly(order.client_cnpj);
        const foundDoc = digitsOnly(extracted.recipient_cnpj);

        let cnpj_status = 'NOT_READ';
        let cnpj_message = 'Não foi possível identificar automaticamente o CNPJ na DANFE — confira visualmente.';
        if (foundDoc) {
            if (!expectedDoc) {
                cnpj_status = 'AUTO_FILLED';
                cnpj_message = `CNPJ ${formatCnpjCpf(foundDoc)} lido da DANFE e preenchido no card.`;
            } else if (expectedDoc === foundDoc) {
                cnpj_status = 'MATCH';
                cnpj_message = `✅ CNPJ/CPF do destinatário (${formatCnpjCpf(foundDoc)}) confere 100% com o cadastro aprovado.`;
            } else {
                cnpj_status = 'MISMATCH';
                cnpj_message = `🚨 DIVERGÊNCIA DE CNPJ: O card foi aprovado para ${order.client_cnpj}, mas a DANFE foi emitida para ${formatCnpjCpf(foundDoc)}${extracted.recipient_name ? ' (' + extracted.recipient_name + ')' : ''}.`;
            }
        }

        // Auditoria de SKU / Modelo e Voltagem nos itens da DANFE
        const items = Array.isArray(extracted.items) ? extracted.items : [];
        const allItemsText = items.map((i) => `${i.code || ''} ${i.description || ''}`).join(' ').toUpperCase();
        const allItemsCompact = allItemsText.replace(/[^A-Z0-9]/g, '');

        const cardSku = String(order.machine_sku || '').trim().toUpperCase();
        const cardSkuCompact = cardSku.replace(/[^A-Z0-9]/g, '');

        // Extrai token de modelo principal (ex: DGF500, BF650, FXJ6050, FRD1000)
        const modelTokens = (String(order.machine_name || '').toUpperCase().match(/\b[A-Z]{2,5}[-/\s]?\d{2,4}[A-Z0-9]*\b/g) || [])
            .map((t) => t.replace(/[^A-Z0-9]/g, ''))
            .filter((t) => t.length >= 4);

        let item_status = 'REVIEW';
        let item_message = 'Confira na lista abaixo se a descrição na NF corresponde ao equipamento validado.';
        if (items.length > 0) {
            const skuMatched = cardSkuCompact && allItemsCompact.includes(cardSkuCompact);
            const modelMatched = modelTokens.some((tok) => allItemsCompact.includes(tok));
            const otherPamqSkus = (allItemsText.match(/\bPAMQ[A-Z0-9]{4,10}\b/g) || []);

            if (skuMatched) {
                item_status = 'MATCH';
                item_message = `✅ SKU ${cardSku} localizado exatamente nos itens faturados da DANFE.`;
            } else if (cardSku && otherPamqSkus.length > 0 && !otherPamqSkus.includes(cardSku)) {
                item_status = 'DIFFERENT_SKU';
                item_message = `🚨 DIVERGÊNCIA DE SKU: O card exige ${cardSku}, porém a DANFE faturou ${otherPamqSkus.join(', ')}!`;
            } else if (modelMatched) {
                item_status = 'MATCH';
                item_message = `✅ Modelo do equipamento localizado nos itens da DANFE.`;
            }
        }

        // Auditoria cruzada de Voltagem (se a descrição do item mencionar voltagem explícita)
        const expectedVolt = detectExpectedVoltageFromChecklist(order.checklist);
        let voltage_status = 'OK';
        let voltage_message = '';
        if (expectedVolt && allItemsText) {
            const mentions380 = /\b380\s*V\b/.test(allItemsText);
            const mentions220 = /\b220\s*V\b/.test(allItemsText);
            const mentions110 = /\b(110|127)\s*V\b/.test(allItemsText);

            if (expectedVolt === '220V' && mentions380 && !mentions220) {
                voltage_status = 'CONFLICT';
                voltage_message = '🚨 CONFLITO DE VOLTAGEM: Checklist aprovou 220V, mas o item da DANFE especifica 380V!';
            } else if (expectedVolt === '380V' && (mentions220 || mentions110) && !mentions380) {
                voltage_status = 'CONFLICT';
                voltage_message = '🚨 CONFLITO DE VOLTAGEM: Checklist aprovou 380V, mas o item da DANFE especifica 220V/110V!';
            } else if (expectedVolt === '110V' && (mentions220 || mentions380) && !mentions110) {
                voltage_status = 'CONFLICT';
                voltage_message = '🚨 CONFLITO DE VOLTAGEM: Checklist aprovou 110V, mas o item da DANFE especifica 220V/380V!';
            }
        }

        const requires_justification = (
            cnpj_status === 'MISMATCH' ||
            item_status === 'DIFFERENT_SKU' ||
            voltage_status === 'CONFLICT'
        );

        return {
            audited_at: new Date().toISOString(),
            source: extracted.source,
            cnpj_status,
            cnpj_message,
            expected_cnpj: order.client_cnpj || '',
            extracted_cnpj: extracted.recipient_cnpj || '',
            extracted_recipient_name: extracted.recipient_name || '',
            item_status,
            item_message,
            voltage_status,
            voltage_message,
            expected_voltage: expectedVolt,
            extracted_items: items,
            extracted_carrier: extracted.carrier_name || '',
            extracted_total_brl: extracted.total_value_brl || 0,
            requires_justification
        };
    }

    // Controle de acesso do ambiente piloto
    function isSuperAdminUser(user) {
        if (!user) return false;
        const uname = String(user.username || '').trim().toLowerCase();
        const role = String(user.role || '').trim().toUpperCase();
        return (
            uname === 'admin' ||
            uname === 'gilson' ||
            uname === 'gilson@tecfag.com.br' ||
            role === 'ADMIN' ||
            role === 'ALL'
        );
    }

    async function getAllowedGuestUsers() {
        try {
            const row = await dbGet(`SELECT setting_value FROM checklist_pilot_settings WHERE setting_key = 'pilot_guest_users_json'`);
            if (row && row.setting_value) {
                const arr = JSON.parse(row.setting_value);
                if (Array.isArray(arr)) return arr.map((u) => String(u).trim().toLowerCase()).filter(Boolean);
            }
        } catch (e) {}
        return [];
    }

    async function requirePilotAccess(req, res, next) {
        if (isSuperAdminUser(req.user)) {
            req.isChecklistSuperAdmin = true;
            return next();
        }
        const guests = await getAllowedGuestUsers();
        const uname = String((req.user && req.user.username) || '').trim().toLowerCase();
        if (uname && guests.includes(uname)) {
            req.isChecklistSuperAdmin = false;
            return next();
        }
        return res.status(403).json({
            error: 'Ambiente Piloto em fase de testes restrito ao Administrador (Gilson).'
        });
    }

    function hydrateOrderRow(row) {
        let checklist = {};
        let timeline = [];
        let danfe_audit = null;
        try { checklist = JSON.parse(row.checklist_json || '{}'); } catch (e) { checklist = {}; }
        try { timeline = JSON.parse(row.timeline_json || '[]'); } catch (e) { timeline = []; }
        try {
            const parsedAudit = JSON.parse(row.danfe_audit_json || '{}');
            if (parsedAudit && parsedAudit.audited_at) danfe_audit = parsedAudit;
        } catch (e) { danfe_audit = null; }

        const health = evaluateChecklistHealth(row.checklist_profile, checklist);
        return {
            ...row,
            checklist,
            timeline,
            danfe_audit,
            has_danfe_file: !!String(row.danfe_filename || '').trim(),
            checklist_health: health
        };
    }

    async function generateNextCardCode() {
        const rows = await dbAll(`SELECT card_code FROM checklist_test_orders`);
        let maxNum = 0;
        for (const r of rows) {
            const m = String(r.card_code || '').match(/(\d+)$/);
            if (m) {
                const n = parseInt(m[1], 10);
                if (n > maxNum) maxNum = n;
            }
        }
        return `CHK-PILOTO-${String(maxNum + 1).padStart(3, '0')}`;
    }

    // ==========================================
    // ROTAS DE PÁGINA E API
    // ==========================================

    app.get(['/checklist-pedidos', '/liberacao-pedidos'], (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.sendFile(path.join(__dirname, 'checklist-teste.html'));
    });

    app.get('/api/order-checklist-test/badge-summary', authenticateToken, async (req, res) => {
        try {
            if (!isSuperAdminUser(req.user)) {
                const guests = await getAllowedGuestUsers();
                const uname = String((req.user && req.user.username) || '').trim().toLowerCase();
                if (!uname || !guests.includes(uname)) {
                    return res.json({ allowed: false, active_count: 0, blocked_count: 0 });
                }
            }
            const rows = await dbAll(`SELECT stage, is_completed, is_blocked FROM checklist_test_orders WHERE is_completed = 0`);
            const blockedCount = rows.filter((r) => r.is_blocked === 1).length;
            return res.json({
                allowed: true,
                active_count: rows.length,
                blocked_count: blockedCount
            });
        } catch (err) {
            return res.json({ allowed: false, active_count: 0, blocked_count: 0 });
        }
    });

    app.get('/api/order-checklist-test/bootstrap', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const rawOrders = await dbAll(`SELECT * FROM checklist_test_orders ORDER BY is_completed ASC, is_blocked DESC, updated_at DESC`);
            const orders = rawOrders.map(hydrateOrderRow);
            const guests = await getAllowedGuestUsers();

            const active = orders.filter((o) => !o.is_completed);
            const summary = {
                total_active: active.length,
                blocked: active.filter((o) => o.is_blocked === 1).length,
                pre_nf_pending: active.filter((o) => o.stage <= 2 && o.is_blocked === 0).length,
                ready_for_nf: active.filter((o) => o.stage === 3 && o.is_blocked === 0).length,
                in_dispatch_or_start: active.filter((o) => (o.stage === 4 || o.stage === 5) && o.is_blocked === 0).length,
                completed: orders.filter((o) => o.is_completed === 1).length
            };

            res.json({
                user: {
                    username: req.user.username,
                    role: req.user.role,
                    isSuperAdmin: !!req.isChecklistSuperAdmin
                },
                stages: STAGES,
                templates: CHECKLIST_PROFILES,
                blockCategories: BLOCK_CATEGORIES,
                sellers: OFFICIAL_SELLERS,
                guestUsers: guests,
                summary,
                orders
            });
        } catch (err) {
            console.error('[CHECKLIST TESTE] Erro em bootstrap:', err);
            res.status(500).json({ error: 'Erro ao carregar ambiente piloto de checklist.' });
        }
    });

    app.get('/api/order-checklist-test/products-search', authenticateToken, requirePilotAccess, (req, res) => {
        const q = String(req.query.q || '').trim().toUpperCase();
        const catalog = getCatalogProducts();
        if (!q) {
            const top = catalog.filter((p) => String(p.sku || '').startsWith('PAMQ')).slice(0, 25).map((p) => ({
                ...p,
                ...detectProfileFromProduct(p.sku, p.name, p.group)
            }));
            return res.json({ items: top });
        }

        const terms = q.split(/\s+/).filter(Boolean);
        const qCompact = q.replace(/[^A-Z0-9]/g, '');
        const matches = [];
        for (const p of catalog) {
            const hay = `${p.sku || ''} ${p.name || ''} ${p.group || ''} ${p.vendorCode || ''}`.toUpperCase();
            const hayCompact = hay.replace(/[^A-Z0-9]/g, '');
            const matchesTerms = terms.every((t) => hay.includes(t) || hayCompact.includes(t.replace(/[^A-Z0-9]/g, '')));
            if (matchesTerms || (qCompact.length >= 3 && hayCompact.includes(qCompact))) {
                matches.push({
                    ...p,
                    ...detectProfileFromProduct(p.sku, p.name, p.group)
                });
                if (matches.length >= 35) break;
            }
        }
        res.json({ items: matches });
    });

    app.post('/api/order-checklist-test/orders', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const b = req.body || {};
            const clientName = String(b.client_name || '').trim();
            const machineName = String(b.machine_name || '').trim();
            if (!clientName || !machineName) {
                return res.status(400).json({ error: 'Informe o Nome do Cliente e a Máquina vendida.' });
            }

            const cardCode = await generateNextCardCode();
            const nowIso = new Date().toISOString();
            const detected = detectProfileFromProduct(b.machine_sku, machineName, '');
            const profileId = CHECKLIST_PROFILES[b.checklist_profile] ? b.checklist_profile : detected.profileId;
            const checklistObj = (b.checklist && typeof b.checklist === 'object') ? b.checklist : {};
            const actorName = String(b.actor_label || req.user.username || 'Admin').trim();

            const timeline = [
                {
                    at: nowIso,
                    actor: actorName,
                    role: String(b.simulated_role || 'Comercial'),
                    type: 'CREATED',
                    text: `Card ${cardCode} criado na Etapa 1 (${machineName}${b.machine_sku ? ' • ' + b.machine_sku : ''}).`
                }
            ];

            const result = await dbRun(`INSERT INTO checklist_test_orders (
                card_code, erp_order_number, proposta_next, client_name, client_cnpj,
                client_contact_name, client_contact_phone, client_city_uf,
                seller_name, seller_email, order_value_brl, payment_terms,
                machine_sku, machine_name, machine_qty, checklist_profile, checklist_json, checklist_notes,
                requires_workshop_sat, stage, is_completed, is_blocked,
                timeline_json, is_demo, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?, 0, ?, ?)`, [
                cardCode,
                String(b.erp_order_number || '').trim(),
                String(b.proposta_next || '').trim(),
                clientName,
                String(b.client_cnpj || '').trim(),
                String(b.client_contact_name || '').trim(),
                String(b.client_contact_phone || '').trim(),
                String(b.client_city_uf || '').trim(),
                String(b.seller_name || '').trim(),
                String(b.seller_email || '').trim(),
                Number(b.order_value_brl) || 0,
                String(b.payment_terms || '').trim(),
                String(b.machine_sku || '').trim(),
                machineName,
                Math.max(1, parseInt(b.machine_qty, 10) || 1),
                profileId,
                JSON.stringify(checklistObj),
                String(b.checklist_notes || '').trim(),
                b.requires_workshop_sat ? 1 : 0,
                JSON.stringify(timeline),
                nowIso,
                nowIso
            ]);

            const created = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [result.lastID]);
            res.json({ ok: true, order: hydrateOrderRow(created) });
        } catch (err) {
            console.error('[CHECKLIST TESTE] Erro ao criar card:', err);
            res.status(500).json({ error: 'Erro ao criar card de teste.' });
        }
    });

    app.put('/api/order-checklist-test/orders/:id', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const existing = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!existing) return res.status(404).json({ error: 'Card não encontrado.' });

            const b = req.body || {};
            const nowIso = new Date().toISOString();
            const profileId = CHECKLIST_PROFILES[b.checklist_profile] ? b.checklist_profile : existing.checklist_profile;
            const checklistObj = (b.checklist && typeof b.checklist === 'object')
                ? b.checklist
                : JSON.parse(existing.checklist_json || '{}');

            let timeline = [];
            try { timeline = JSON.parse(existing.timeline_json || '[]'); } catch (e) {}

            if (b.log_message) {
                timeline.push({
                    at: nowIso,
                    actor: String(b.actor_label || req.user.username || 'Admin'),
                    role: String(b.simulated_role || 'Sistema'),
                    type: 'UPDATED',
                    text: String(b.log_message)
                });
            }

            await dbRun(`UPDATE checklist_test_orders SET
                erp_order_number = ?,
                proposta_next = ?,
                client_name = ?,
                client_cnpj = ?,
                client_contact_name = ?,
                client_contact_phone = ?,
                client_city_uf = ?,
                seller_name = ?,
                seller_email = ?,
                order_value_brl = ?,
                payment_terms = ?,
                machine_sku = ?,
                machine_name = ?,
                machine_qty = ?,
                checklist_profile = ?,
                checklist_json = ?,
                checklist_notes = ?,
                backoffice_approved = ?,
                nf_number = ?,
                nf_date = ?,
                payment_cleared = ?,
                requires_workshop_sat = ?,
                serial_number = ?,
                physical_voltage_checked = ?,
                manual_checklist_packed = ?,
                carrier_name = ?,
                dispatch_date = ?,
                pre_install_sent = ?,
                delivery_confirmed = ?,
                startup_completed = ?,
                startup_tech_name = ?,
                posvenda_notes = ?,
                danfe_mismatch_justification = ?,
                timeline_json = ?,
                updated_at = ?
            WHERE id = ?`, [
                b.erp_order_number !== undefined ? String(b.erp_order_number).trim() : existing.erp_order_number,
                b.proposta_next !== undefined ? String(b.proposta_next).trim() : existing.proposta_next,
                b.client_name !== undefined ? String(b.client_name).trim() : existing.client_name,
                b.client_cnpj !== undefined ? String(b.client_cnpj).trim() : existing.client_cnpj,
                b.client_contact_name !== undefined ? String(b.client_contact_name).trim() : existing.client_contact_name,
                b.client_contact_phone !== undefined ? String(b.client_contact_phone).trim() : existing.client_contact_phone,
                b.client_city_uf !== undefined ? String(b.client_city_uf).trim() : existing.client_city_uf,
                b.seller_name !== undefined ? String(b.seller_name).trim() : existing.seller_name,
                b.seller_email !== undefined ? String(b.seller_email).trim() : existing.seller_email,
                b.order_value_brl !== undefined ? (Number(b.order_value_brl) || 0) : existing.order_value_brl,
                b.payment_terms !== undefined ? String(b.payment_terms).trim() : existing.payment_terms,
                b.machine_sku !== undefined ? String(b.machine_sku).trim() : existing.machine_sku,
                b.machine_name !== undefined ? String(b.machine_name).trim() : existing.machine_name,
                b.machine_qty !== undefined ? Math.max(1, parseInt(b.machine_qty, 10) || 1) : existing.machine_qty,
                profileId,
                JSON.stringify(checklistObj),
                b.checklist_notes !== undefined ? String(b.checklist_notes).trim() : existing.checklist_notes,
                b.backoffice_approved !== undefined ? (b.backoffice_approved ? 1 : 0) : existing.backoffice_approved,
                b.nf_number !== undefined ? String(b.nf_number).trim() : existing.nf_number,
                b.nf_date !== undefined ? String(b.nf_date).trim() : existing.nf_date,
                b.payment_cleared !== undefined ? (b.payment_cleared ? 1 : 0) : existing.payment_cleared,
                b.requires_workshop_sat !== undefined ? (b.requires_workshop_sat ? 1 : 0) : existing.requires_workshop_sat,
                b.serial_number !== undefined ? String(b.serial_number).trim() : existing.serial_number,
                b.physical_voltage_checked !== undefined ? (b.physical_voltage_checked ? 1 : 0) : existing.physical_voltage_checked,
                b.manual_checklist_packed !== undefined ? (b.manual_checklist_packed ? 1 : 0) : existing.manual_checklist_packed,
                b.carrier_name !== undefined ? String(b.carrier_name).trim() : existing.carrier_name,
                b.dispatch_date !== undefined ? String(b.dispatch_date).trim() : existing.dispatch_date,
                b.pre_install_sent !== undefined ? (b.pre_install_sent ? 1 : 0) : existing.pre_install_sent,
                b.delivery_confirmed !== undefined ? (b.delivery_confirmed ? 1 : 0) : existing.delivery_confirmed,
                b.startup_completed !== undefined ? (b.startup_completed ? 1 : 0) : existing.startup_completed,
                b.startup_tech_name !== undefined ? String(b.startup_tech_name).trim() : existing.startup_tech_name,
                b.posvenda_notes !== undefined ? String(b.posvenda_notes).trim() : existing.posvenda_notes,
                b.danfe_mismatch_justification !== undefined ? String(b.danfe_mismatch_justification).trim() : (existing.danfe_mismatch_justification || ''),
                JSON.stringify(timeline),
                nowIso,
                id
            ]);

            const updated = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            res.json({ ok: true, order: hydrateOrderRow(updated) });
        } catch (err) {
            console.error('[CHECKLIST TESTE] Erro ao atualizar card:', err);
            res.status(500).json({ error: 'Erro ao salvar dados do card.' });
        }
    });

    // AVANÇAR DE ETAPA COM TRAVAS RÍGIDAS DE SEGURANÇA (PRÉ-NF E EXPEDIÇÃO)
    app.post('/api/order-checklist-test/orders/:id/advance', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw) return res.status(404).json({ error: 'Card não encontrado.' });

            const order = hydrateOrderRow(raw);
            const b = req.body || {};
            const actor = String(b.actor_label || req.user.username || 'Admin');
            const simRole = String(b.simulated_role || 'Admin');
            const nowIso = new Date().toISOString();

            if (order.is_blocked === 1) {
                return res.status(400).json({
                    error: `TRAVA ATIVA: Este pedido está bloqueado (${order.block_reason}). Resolva e destrave a pendência antes de avançar.`
                });
            }

            if (order.is_completed === 1) {
                return res.status(400).json({ error: 'Este pedido já foi concluído em todas as 5 etapas.' });
            }

            const health = order.checklist_health;
            let nextStage = order.stage + 1;
            let markCompleted = 0;
            let extraSql = '';
            const extraParams = [];
            let milestoneText = '';

            // TRAVA ETAPA 1 -> ETAPA 2 (Comercial -> Back Office)
            if (order.stage === 1) {
                if (health.status === 'HAS_INCOMPATIBILITY') {
                    const firstIssue = health.blockingItems[0];
                    return res.status(400).json({
                        error: `IMPEDIMENTO TÉCNICO NO CHECKLIST: "${firstIssue.label}" está marcado como incompatível/pendente. Alinhe com o cliente antes de enviar ao Back Office ou clique em "🚨 Sinalizar Pendência / Travar".`
                    });
                }
                if (health.status !== 'COMPLETE_OK') {
                    return res.status(400).json({
                        error: `CHECKLIST INCOMPLETO: Faltam ${health.missingItems.length} item(ns) obrigatório(s) (${health.missingItems.slice(0, 2).join('; ')}).`
                    });
                }
                milestoneText = 'Etapa 1 concluída pelo Comercial (Checklist Técnico 100% preenchido e compatível). Enviado para Conferência Pré-NF (Back Office / Rafaela).';
            }
            // TRAVA ETAPA 2 -> ETAPA 3 (Back Office -> Financeiro: A TRAVA PRÉ-NF!)
            else if (order.stage === 2) {
                if (health.status !== 'COMPLETE_OK') {
                    return res.status(400).json({
                        error: 'TRAVA PRÉ-NF: Não é permitido liberar para Faturamento com item técnico incompatível ou incompleto no Checklist!'
                    });
                }
                if (!String(order.client_cnpj || '').trim()) {
                    return res.status(400).json({
                        error: 'TRAVA PRÉ-NF: Preencha o CNPJ/CPF do cliente antes de liberar o faturamento ao Financeiro.'
                    });
                }
                if (!String(order.proposta_next || '').trim() && !String(order.erp_order_number || '').trim()) {
                    return res.status(400).json({
                        error: 'TRAVA PRÉ-NF: Informe ao menos o Nº da Proposta Next ou Nº do Pedido antes de liberar para Nota Fiscal.'
                    });
                }
                extraSql = ', backoffice_approved = 1, backoffice_approved_by = ?, backoffice_approved_at = ?';
                extraParams.push(actor, nowIso);
                milestoneText = '✅ VALIDAÇÃO PRÉ-NF APROVADA (Back Office): Documentação + Pré-requisitos técnicos 100% validados. Autorizada emissão da Nota Fiscal pelo Financeiro.';
            }
            // TRAVA ETAPA 3 -> ETAPA 4 (Financeiro -> Estoque)
            else if (order.stage === 3) {
                if (!String(order.nf_number || '').trim()) {
                    return res.status(400).json({
                        error: 'Anexe a DANFE (PDF/XML) ou informe o Número da Nota Fiscal emitida antes de liberar para separação no Estoque.'
                    });
                }
                if (order.danfe_audit && order.danfe_audit.requires_justification) {
                    const just = String(order.danfe_mismatch_justification || '').trim();
                    if (just.length < 6) {
                        return res.status(400).json({
                            error: 'AUDITORIA DA DANFE: Há uma divergência detectada entre a Nota Fiscal e o Card (CNPJ, SKU ou Voltagem). Substitua pela DANFE correta ou registre a justificativa autorizada (ex: Faturamento via Leasing / Filial) antes de liberar ao Estoque.'
                        });
                    }
                }
                if (!order.payment_cleared) {
                    return res.status(400).json({
                        error: 'Confirme a liberação financeira / condição de pagamento validada antes de enviar ao Estoque.'
                    });
                }
                extraSql = ', finance_approved_by = ?, finance_approved_at = ?';
                extraParams.push(actor, nowIso);
                milestoneText = `✅ FATURAMENTO & FINANCEIRO LIBERADOS: NF ${order.nf_number}${order.has_danfe_file ? ' (DANFE anexada e auditada)' : ''} liberada para Estoque (Márcio) separar e expedir.${order.danfe_mismatch_justification ? ' Justificativa registrada: ' + order.danfe_mismatch_justification : ''}`;
            }
            // TRAVA ETAPA 4 -> ETAPA 5 (Estoque -> Pós-Venda / Entrega & Start)
            else if (order.stage === 4) {
                if (!String(order.serial_number || '').trim()) {
                    return res.status(400).json({
                        error: 'Informe o Número de Série físico da máquina separada antes de confirmar a expedição.'
                    });
                }
                if (!order.physical_voltage_checked) {
                    return res.status(400).json({
                        error: 'Marque a confirmação de conferência física da máquina (voltagem na plaqueta / acessórios) antes de despachar.'
                    });
                }
                extraSql = ', stock_approved_by = ?, stock_approved_at = ?, dispatch_date = COALESCE(NULLIF(dispatch_date, \'\'), ?)';
                extraParams.push(actor, nowIso, nowIso.slice(0, 10));
                milestoneText = `🚚 EXPEDIÇÃO CONCLUÍDA (Estoque): Máquina N/S ${order.serial_number} conferida fisicamente e despachada${order.carrier_name ? ' via ' + order.carrier_name : ''}. Passagem de bastão entregue ao Pós-Venda (Patrícia / Raiane).`;
            }
            // TRAVA ETAPA 5 -> CONCLUÍDO & ARQUIVADO AUTOMATICAMENTE NO HISTÓRICO (Pós-Venda)
            else if (order.stage === 5) {
                if (!order.delivery_confirmed || !order.startup_completed) {
                    return res.status(400).json({
                        error: 'Confirme a Entrega no Cliente e a conclusão da Orientação / Start Técnico para encerrar o fluxo.'
                    });
                }
                nextStage = 5;
                markCompleted = 1;
                extraSql = ', completed_at = ?';
                extraParams.push(nowIso);
                milestoneText = `🏁 CICLO 100% CONCLUÍDO (Pós-Venda): Equipamento entregue e start técnico realizado com sucesso${order.startup_tech_name ? ' (' + order.startup_tech_name + ')' : ''}. Card arquivado automaticamente em Histórico de Concluídos!`;
            }

            const timeline = Array.isArray(order.timeline) ? order.timeline : [];
            timeline.push({
                at: nowIso,
                actor,
                role: simRole,
                type: markCompleted ? 'COMPLETED' : 'APPROVED',
                text: milestoneText
            });

            await dbRun(
                `UPDATE checklist_test_orders SET stage = ?, is_completed = ?, timeline_json = ?, updated_at = ? ${extraSql} WHERE id = ?`,
                [nextStage, markCompleted, JSON.stringify(timeline), nowIso, ...extraParams, id]
            );

            const updated = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            res.json({ ok: true, message: milestoneText, order: hydrateOrderRow(updated) });
        } catch (err) {
            console.error('[CHECKLIST TESTE] Erro ao avançar etapa:', err);
            res.status(500).json({ error: 'Erro interno ao avançar etapa.' });
        }
    });

    app.post('/api/order-checklist-test/orders/:id/return-stage', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw) return res.status(404).json({ error: 'Card não encontrado.' });

            const b = req.body || {};
            const reason = String(b.reason || '').trim();
            if (reason.length < 5) {
                return res.status(400).json({ error: 'Informe o motivo claro da devolução para a etapa anterior.' });
            }

            const targetStage = Math.max(1, Math.min(5, parseInt(b.target_stage, 10) || (raw.stage - 1)));
            const nowIso = new Date().toISOString();
            const actor = String(b.actor_label || req.user.username || 'Admin');
            const simRole = String(b.simulated_role || 'Admin');

            let timeline = [];
            try { timeline = JSON.parse(raw.timeline_json || '[]'); } catch (e) {}
            const stageObj = STAGES.find((s) => s.stage === targetStage);
            timeline.push({
                at: nowIso,
                actor,
                role: simRole,
                type: 'RETURNED',
                text: `↩️ Devolvido para "${stageObj ? stageObj.title : 'Etapa ' + targetStage}". Motivo: ${reason}`
            });

            await dbRun(
                `UPDATE checklist_test_orders SET stage = ?, is_completed = 0, timeline_json = ?, updated_at = ? WHERE id = ?`,
                [targetStage, JSON.stringify(timeline), nowIso, id]
            );

            const updated = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            res.json({ ok: true, order: hydrateOrderRow(updated) });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao devolver etapa.' });
        }
    });

    // BLOQUEIO TRANSPARENTE (FIM DO GENÉRICO "AGUARDANDO CHECKLIST")
    app.post('/api/order-checklist-test/orders/:id/block', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw) return res.status(404).json({ error: 'Card não encontrado.' });

            const b = req.body || {};
            const catCode = String(b.block_category || '').trim();
            const catObj = BLOCK_CATEGORIES.find((c) => c.code === catCode);
            const reason = String(b.block_reason || '').trim();
            if (!catObj) {
                return res.status(400).json({ error: 'Selecione a Categoria Exata da pendência (bloqueio genérico não é permitido).' });
            }
            if (reason.length < 8) {
                return res.status(400).json({ error: 'Descreva claramente qual é o ponto exato da pendência para evitar ruído entre os setores.' });
            }

            const actionOwner = String(b.block_action_owner || catObj.defaultOwner).trim();
            const actor = String(b.actor_label || req.user.username || 'Admin');
            const simRole = String(b.simulated_role || 'Admin');
            const nowIso = new Date().toISOString();

            let timeline = [];
            try { timeline = JSON.parse(raw.timeline_json || '[]'); } catch (e) {}
            timeline.push({
                at: nowIso,
                actor,
                role: simRole,
                type: 'BLOCKED',
                category: catObj.label,
                text: `🚨 PEDIDO TRAVADO [${catObj.label}]: ${reason} • Ação/Envolvidos: ${actionOwner} (Notificação automática simulada p/ Vendedor + Liderança Comercial Vinícius + Pós-Venda).`
            });

            await dbRun(`UPDATE checklist_test_orders SET
                is_blocked = 1,
                block_category = ?,
                block_reason = ?,
                block_action_owner = ?,
                blocked_by = ?,
                blocked_at = ?,
                timeline_json = ?,
                updated_at = ?
            WHERE id = ?`, [
                catCode,
                reason,
                actionOwner,
                `${actor} (${simRole})`,
                nowIso,
                JSON.stringify(timeline),
                nowIso,
                id
            ]);

            const updated = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            res.json({ ok: true, order: hydrateOrderRow(updated) });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao registrar bloqueio.' });
        }
    });

    app.post('/api/order-checklist-test/orders/:id/unblock', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw) return res.status(404).json({ error: 'Card não encontrado.' });

            const b = req.body || {};
            const resolution = String(b.resolution_note || '').trim();
            if (resolution.length < 5) {
                return res.status(400).json({ error: 'Registre como a pendência foi resolvida para manter o histórico claro para todos.' });
            }

            const actor = String(b.actor_label || req.user.username || 'Admin');
            const simRole = String(b.simulated_role || 'Admin');
            const nowIso = new Date().toISOString();

            let timeline = [];
            try { timeline = JSON.parse(raw.timeline_json || '[]'); } catch (e) {}
            timeline.push({
                at: nowIso,
                actor,
                role: simRole,
                type: 'UNBLOCKED',
                text: `✅ PENDÊNCIA RESOLVIDA & PEDIDO DESTRAVADO: ${resolution}`
            });

            await dbRun(`UPDATE checklist_test_orders SET
                is_blocked = 0,
                block_category = '',
                block_reason = '',
                block_action_owner = '',
                blocked_by = '',
                blocked_at = '',
                timeline_json = ?,
                updated_at = ?
            WHERE id = ?`, [
                JSON.stringify(timeline),
                nowIso,
                id
            ]);

            const updated = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            res.json({ ok: true, order: hydrateOrderRow(updated) });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao destravar pedido.' });
        }
    });

    app.post('/api/order-checklist-test/orders/:id/comment', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw) return res.status(404).json({ error: 'Card não encontrado.' });

            const b = req.body || {};
            const text = String(b.text || '').trim();
            if (!text) return res.status(400).json({ error: 'Digite uma mensagem.' });

            const actor = String(b.actor_label || req.user.username || 'Admin');
            const simRole = String(b.simulated_role || 'Admin');
            const nowIso = new Date().toISOString();

            let timeline = [];
            try { timeline = JSON.parse(raw.timeline_json || '[]'); } catch (e) {}
            timeline.push({
                at: nowIso,
                actor,
                role: simRole,
                type: 'COMMENT',
                text
            });

            await dbRun(
                `UPDATE checklist_test_orders SET timeline_json = ?, updated_at = ? WHERE id = ?`,
                [JSON.stringify(timeline), nowIso, id]
            );
            const updated = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            res.json({ ok: true, order: hydrateOrderRow(updated) });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao adicionar comentário.' });
        }
    });

    // UPLOAD & LEITURA AUTOMÁTICA DE DANFE (PDF / XML) NA ETAPA 3 COM AUDITORIA CRUZADA
    app.post('/api/order-checklist-test/orders/:id/upload-danfe', authenticateToken, requirePilotAccess, danfeUpload.single('danfe_file'), async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw) return res.status(404).json({ error: 'Card não encontrado.' });
            if (!req.file || !req.file.buffer) {
                return res.status(400).json({ error: 'Selecione um arquivo PDF ou XML de Nota Fiscal (DANFE).' });
            }

            const origName = String(req.file.originalname || 'danfe.pdf');
            const ext = origName.toLowerCase().endsWith('.xml') ? '.xml' : '.pdf';
            const safeCode = String(raw.card_code || `order_${id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
            const storedFilename = `${safeCode}_danfe_${Date.now()}${ext}`;
            const fullPath = path.join(DANFE_DIR, storedFilename);

            // Remove arquivo anterior caso esteja substituindo a DANFE
            if (raw.danfe_filename) {
                const oldPath = path.join(DANFE_DIR, path.basename(raw.danfe_filename));
                if (fs.existsSync(oldPath)) {
                    try { fs.unlinkSync(oldPath); } catch (e) {}
                }
            }
            fs.writeFileSync(fullPath, req.file.buffer);

            const order = hydrateOrderRow(raw);
            const extracted = await extractDanfeData(req.file.buffer, origName);
            const audit = auditDanfeAgainstOrder(order, extracted);

            const nowIso = new Date().toISOString();
            const actor = String((req.body && req.body.actor_label) || req.user.username || 'Financeiro');
            const simRole = String((req.body && req.body.simulated_role) || 'Financeiro');

            const newNfNumber = extracted.nf_number || raw.nf_number || '';
            const newNfDate = extracted.nf_date || raw.nf_date || nowIso.slice(0, 10);
            const newCarrier = raw.carrier_name || extracted.carrier_name || '';
            const newCityUf = raw.client_city_uf || extracted.recipient_city_uf || '';
            const newCnpj = (!String(raw.client_cnpj || '').trim() && extracted.recipient_cnpj)
                ? extracted.recipient_cnpj
                : raw.client_cnpj;

            const timeline = Array.isArray(order.timeline) ? order.timeline : [];
            const auditBadge = audit.requires_justification
                ? `⚠️ DIVERGÊNCIA DETECTADA (${[audit.cnpj_status === 'MISMATCH' ? 'CNPJ diferente' : '', audit.item_status === 'DIFFERENT_SKU' ? 'SKU diferente' : '', audit.voltage_status === 'CONFLICT' ? 'Conflito de Voltagem' : ''].filter(Boolean).join(', ')})`
                : '✅ Auditoria Cruzada OK (CNPJ e Equipamento compatíveis)';

            timeline.push({
                at: nowIso,
                actor,
                role: simRole,
                type: audit.requires_justification ? 'RETURNED' : 'APPROVED',
                text: `📄 DANFE ANEXADA & LIDA AUTOMATICAMENTE (${origName}): NF ${newNfNumber || 's/n'} • Emissão ${newNfDate}${extracted.carrier_name ? ' • Transp.: ' + extracted.carrier_name : ''} • ${auditBadge}.`
            });

            await dbRun(`UPDATE checklist_test_orders SET
                nf_number = ?,
                nf_date = ?,
                carrier_name = ?,
                client_city_uf = ?,
                client_cnpj = ?,
                danfe_filename = ?,
                danfe_original_name = ?,
                danfe_access_key = ?,
                danfe_total_brl = ?,
                danfe_audit_json = ?,
                danfe_mismatch_justification = '',
                timeline_json = ?,
                updated_at = ?
            WHERE id = ?`, [
                newNfNumber,
                newNfDate,
                newCarrier,
                newCityUf,
                newCnpj,
                storedFilename,
                origName,
                extracted.access_key || '',
                Number(extracted.total_value_brl) || 0,
                JSON.stringify(audit),
                JSON.stringify(timeline),
                nowIso,
                id
            ]);

            const updated = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            res.json({
                ok: true,
                extracted,
                audit,
                order: hydrateOrderRow(updated)
            });
        } catch (err) {
            console.error('[CHECKLIST TESTE] Erro em upload-danfe:', err);
            res.status(500).json({ error: 'Erro ao processar arquivo da DANFE.' });
        }
    });

    app.get('/api/order-checklist-test/orders/:id/danfe-file', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT danfe_filename, danfe_original_name FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw || !raw.danfe_filename) {
                return res.status(404).send('Nenhuma DANFE anexada a este pedido.');
            }
            const filePath = path.join(DANFE_DIR, path.basename(raw.danfe_filename));
            if (!fs.existsSync(filePath)) {
                return res.status(404).send('Arquivo de DANFE não localizado no disco.');
            }
            const isXml = filePath.toLowerCase().endsWith('.xml');
            res.setHeader('Content-Type', isXml ? 'application/xml; charset=utf-8' : 'application/pdf');
            res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(raw.danfe_original_name || raw.danfe_filename)}"`);
            res.sendFile(filePath);
        } catch (err) {
            res.status(500).send('Erro ao abrir arquivo da DANFE.');
        }
    });

    app.delete('/api/order-checklist-test/orders/:id', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT danfe_filename FROM checklist_test_orders WHERE id = ?`, [id]);
            if (raw && raw.danfe_filename) {
                const fp = path.join(DANFE_DIR, path.basename(raw.danfe_filename));
                if (fs.existsSync(fp)) { try { fs.unlinkSync(fp); } catch (e) {} }
            }
            await dbRun(`DELETE FROM checklist_test_orders WHERE id = ?`, [id]);
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao excluir card de teste.' });
        }
    });

    app.post('/api/order-checklist-test/reset-demo', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const mode = String((req.body && req.body.mode) || 'SEED_DEMO').toUpperCase();
            if (mode === 'CLEAR_ALL') {
                const filesRows = await dbAll(`SELECT danfe_filename FROM checklist_test_orders WHERE danfe_filename != ''`);
                for (const r of filesRows) {
                    const fp = path.join(DANFE_DIR, path.basename(r.danfe_filename));
                    if (fs.existsSync(fp)) { try { fs.unlinkSync(fp); } catch (e) {} }
                }
                await dbRun(`DELETE FROM checklist_test_orders`);
            } else {
                await seedDemoScenarios();
            }
            res.json({ ok: true, mode });
        } catch (err) {
            console.error('[CHECKLIST TESTE] Erro em reset-demo:', err);
            res.status(500).json({ error: 'Erro ao redefinir dados de demonstração.' });
        }
    });

    app.put('/api/order-checklist-test/pilot-access', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            if (!req.isChecklistSuperAdmin) {
                return res.status(403).json({ error: 'Apenas o Administrador Geral pode gerenciar convidados do piloto.' });
            }
            const list = Array.isArray(req.body && req.body.guestUsers)
                ? req.body.guestUsers.map((u) => String(u || '').trim().toLowerCase()).filter(Boolean)
                : [];
            await dbRun(
                `INSERT OR REPLACE INTO checklist_pilot_settings (setting_key, setting_value, updated_at) VALUES ('pilot_guest_users_json', ?, ?)`,
                [JSON.stringify([...new Set(list)]), new Date().toISOString()]
            );
            res.json({ ok: true, guestUsers: [...new Set(list)] });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao atualizar lista de acesso ao piloto.' });
        }
    });
};
