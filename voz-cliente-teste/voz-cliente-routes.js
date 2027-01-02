const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const multer = require('multer');

/**
 * Módulo Piloto / Página Teste Isolada: "EU SOU SUA VOZ AQUI" (Voz do Cliente & Acolhimento Comercial)
 * Rotas: /sou-sua-voz (e /eu-sou-sua-voz) + /api/customer-voice-test/*
 * - Banco SQLite 100% isolado: tecfag_voz_cliente_teste.db (Modo WAL — zero impacto no banco principal do MRP, Peças, Checklist ou TecfagChat)
 * - Leitura 100% Somente-Leitura (Read-Only) nas bases do MRP (Projetos, Importações/EADI, Peças SOL-PEC e 65 Checklists Oficiais)
 *   com blindagem total contra exposição de fornecedores internacionais, invoices de fábrica ou custos FOB
 * - Portaria da Recepcionista (15s) com rastreio de acolhimento (Atendeu / Não Atendeu c/ SLA 30min / Pediu p/ Transferir s/ Atender)
 * - Arquitetura Plug & Play pronta para integração futura com o TecfagChat (CNPJ, WhatsApp E.164, e-mail vendedor, deal_id, conversation_id, operator_id e Webhook)
 */
module.exports = function registerCustomerVoiceTestModule({
    app,
    mrpDb,
    authenticateToken,
    DB_DIR
}) {
    const VOICE_DB_PATH = path.join(DB_DIR, 'tecfag_voz_cliente_teste.db');
    const VOICE_ATTACH_DIR = path.join(DB_DIR, 'voz_cliente_teste_anexos');
    const PARTS_DB_PATH = process.env.PARTS_DATABASE_PATH || path.join(DB_DIR, 'tecfag_pecas.db');
    const PRODUCTS_JSON_PATH = path.join(__dirname, '..', 'data', 'products.json');
    const OFFICIAL_CHECKLISTS_PATH = path.join(__dirname, '..', 'checklist-teste', 'official-checklists-catalog.json');

    [DB_DIR, VOICE_ATTACH_DIR].forEach((dir) => {
        if (!fs.existsSync(dir)) {
            try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
        }
    });

    const upload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 12 * 1024 * 1024 }
    });

    // =========================================================================
    // CATÁLOGO DE PRODUTOS & 65 CHECKLISTS OFICIAIS (CACHE SOMENTE-LEITURA)
    // =========================================================================
    let cachedProducts = null;
    function getCatalogProducts() {
        if (cachedProducts) return cachedProducts;
        try {
            if (fs.existsSync(PRODUCTS_JSON_PATH)) {
                const parsed = JSON.parse(fs.readFileSync(PRODUCTS_JSON_PATH, 'utf8'));
                if (Array.isArray(parsed)) {
                    cachedProducts = parsed;
                    return cachedProducts;
                }
            }
        } catch (e) {}
        cachedProducts = [];
        return cachedProducts;
    }

    let cachedChecklistTemplates = null;
    function getOfficialChecklists() {
        if (cachedChecklistTemplates) return cachedChecklistTemplates;
        try {
            if (fs.existsSync(OFFICIAL_CHECKLISTS_PATH)) {
                const parsed = JSON.parse(fs.readFileSync(OFFICIAL_CHECKLISTS_PATH, 'utf8'));
                if (parsed && Array.isArray(parsed.templates)) {
                    cachedChecklistTemplates = parsed.templates;
                    return cachedChecklistTemplates;
                }
            }
        } catch (e) {}
        cachedChecklistTemplates = [];
        return cachedChecklistTemplates;
    }

    // =========================================================================
    // CONSTANTES DE GOVERNANÇA, DEPARTAMENTOS, 3 ETAPAS ENXUTAS & DESTINATÁRIOS
    // =========================================================================
    const STAGES = [
        {
            stage: 1,
            key: 'ACOLHIMENTO_VENDEDOR',
            title: '1. Acolher / Retornar',
            ownerLabel: 'Vendedor (Dono da Conta)',
            color: '#38bdf8',
            sla: 'Retorno lig.: até 30 min'
        },
        {
            stage: 2,
            key: 'COM_SETOR_INTERNO',
            title: '2. Com o Setor Interno',
            ownerLabel: 'Departamento Acionado',
            color: '#f59e0b',
            sla: 'Resolver e devolver'
        },
        {
            stage: 3,
            key: 'RETORNO_AO_CLIENTE',
            title: '3. Pronto ➔ Avisar Cliente',
            ownerLabel: 'Vendedor (Fechar na Ponta)',
            color: '#10b981',
            sla: 'Avisar no mesmo dia'
        }
    ];

    const DEPARTMENTS = [
        { code: 'PECAS', label: '⚙️ Peças & Reposição', leader: 'Guilherme / Keicy / Raiane', color: '#f59e0b', nextIntegrationHint: 'Consulta prateleira Next + SOL-PEC no MRP' },
        { code: 'ASSISTENCIA', label: '🛠️ Assistência Técnica & Pós-Venda', leader: 'Patrícia / Raiane', color: '#ec4899', nextIntegrationHint: 'Triagem técnica, garantia e suporte em vídeo/campo' },
        { code: 'FINANCEIRO', label: '💰 Financeiro & Faturamento', leader: 'Fernanda Cristina', color: '#10b981', nextIntegrationHint: '2ª via boleto, liberação financeira e NF no NEXT ONE' },
        { code: 'LOGISTICA', label: '📦 Expedição & Estoque (Doca)', leader: 'Márcio / Viviane / Alifer', color: '#06b6d4', nextIntegrationHint: 'Retirada máquina nova, coleta e rastreio transportadora' },
        { code: 'PROJETOS', label: '🤖 Engenharia & Projetos', leader: 'Fernando Mendes', color: '#8b5cf6', nextIntegrationHint: 'Cronograma técnico, amostras, SAT e customizações' },
        { code: 'BACKOFFICE', label: '📋 Back Office Comercial', leader: 'Rafaela Lima', color: '#38bdf8', nextIntegrationHint: 'Pedidos Next, contratos, aditivos e documentação' },
        { code: 'COMEX', label: '🛃 Importação & Comex', leader: 'Jhenifer', color: '#a855f7', nextIntegrationHint: 'Documentos originais FedEx, desembaraço e importação' }
    ];

    const WALKIN_PURPOSES = [
        { code: 'RETIRADA_PECA', label: '⚙️ Buscar / Comprar Peça', defaultArea: 'Peças (Guilherme / Keicy)' },
        { code: 'MAQUINA_MANUTENCAO', label: '🛠️ Máquina p/ Conserto / Manutenção', defaultArea: 'Assistência (Patrícia / Raiane)' },
        { code: 'MAQUINA_NOVA', label: '📦 Retirar Máquina Nova (Expedição)', defaultArea: 'Expedição (Márcio / Viviane / Alifer)' },
        { code: 'VISITA_COMERCIAL', label: '🤝 Visita / Show Room / Reunião', defaultArea: 'Comercial / Engenharia' }
    ];

    const DELIVERY_CATEGORIES = [
        { code: 'FEDEX_COMEX', label: '✈️ FedEx (Importação / Exportação)', defaultRecipient: 'JHENIFER_COMEX' },
        { code: 'DHL_COMEX', label: '✈️ DHL (Importação / Exportação)', defaultRecipient: 'JHENIFER_COMEX' },
        { code: 'UPS_COMEX', label: '✈️ UPS (Importação / Exportação)', defaultRecipient: 'JHENIFER_COMEX' },
        { code: 'CARTORIO', label: '⚖️ Carta de Cartório / Notificação', defaultRecipient: 'FINANCEIRO' },
        { code: 'CARTAO_RH', label: '💳 Cartão / Cartão Alimentação', defaultRecipient: 'RH_JERLAYNE' },
        { code: 'CONTA_CONSUMO', label: '💧 Conta de Água / Luz / Telefonia', defaultRecipient: 'FINANCEIRO' },
        { code: 'MERCADO_LIVRE', label: '📦 Mercado Livre / Compras Internas', defaultRecipient: 'DOCA_EXPEDICAO' },
        { code: 'CORREIOS_DOCA', label: '📮 Correios (Apoio à Expedição / Doca)', defaultRecipient: 'DOCA_EXPEDICAO' },
        { code: 'AMOSTRA_CLIENTE', label: '🧪 Amostra de Cliente p/ Teste', defaultRecipient: 'PROJETOS_FERNANDO' }
    ];

    const RECEPTION_RECIPIENTS = [
        { key: 'JHENIFER_COMEX', label: 'Jhenifer (Importação / Comex)', matchUsers: ['jhenifer', 'adm@tecfag.com.br'] },
        { key: 'DOCA_EXPEDICAO', label: 'Expedição / Doca (Márcio, Viviane, Alifer)', matchUsers: ['marcio', 'almoxarifado2', 'almoxarifado2@tecfag.com.br', 'viviane', 'alifer', 'estoque'] },
        { key: 'FINANCEIRO', label: 'Financeiro (Fernanda Cristina)', matchUsers: ['fernanda', 'financeiro3', 'financeiro3@tecfag.com.br', 'financeiro@tecfag.com.br', 'financeiro4@tecfag.com.br'] },
        { key: 'RH_JERLAYNE', label: 'RH / DHO (Jerlayne)', matchUsers: ['jerlayne', 'dho@tecfag.com.br', 'rh@tecfag.com.br'] },
        { key: 'PROJETOS_FERNANDO', label: 'Engenharia & Projetos (Fernando)', matchUsers: ['fernando', 'projetos', 'projetos@grupo.tecfag.com.br', 'engenharia'] },
        { key: 'ASSISTENCIA', label: 'Assistência / Pós-Venda (Patrícia / Raiane)', matchUsers: ['patricia', 'vendas6', 'contato@tecfag.com.br', 'raiane', 'assistencia', 'assistencia@tecfag.com.br'] },
        { key: 'PECAS_BALCAO', label: 'Vendas de Peças (Guilherme / Keicy)', matchUsers: ['vendas18', 'vendas18@tecfag.com.br', 'vendas21', 'vendas21@tecfag.com.br'] },
        { key: 'DIRETORIA', label: 'Diretoria / Gerência (Gilson / Vinícius)', matchUsers: ['admin', 'gilson', 'gilson@tecfag.com.br', 'vendas9', 'vendas9@tecfag.com.br', 'vinicius'] }
    ];

    const URGENCY_LEVELS = [
        { code: 'MAQUINA_PARADA', label: '🔴 Máquina Parada no Cliente', slaHours: 2, followupDays: 1, color: '#ef4444' },
        { code: 'URGENTE', label: '🟡 Urgente / Impacto Comercial', slaHours: 4, followupDays: 2, color: '#f59e0b' },
        { code: 'ROTINA', label: '🟢 Rotina / Solicitação Padrão', slaHours: 24, followupDays: 4, color: '#10b981' }
    ];

    const REQUEST_TOPICS = [
        { code: 'PECA_REPOSICAO', label: '⚙️ Peça de Reposição (Tem em estoque? / Prazo de chegada)', defaultDept: 'PECAS' },
        { code: 'PRAZO_ATRASO_MAQUINA', label: '🚢 Prazo de Chegada / Por que minha máquina atrasou?', defaultDept: 'PROJETOS' },
        { code: 'DIFICULDADE_USO_TECNICA', label: '🛠️ Dificuldade no Uso / Regulagem / Falha na Máquina', defaultDept: 'ASSISTENCIA' },
        { code: 'FINANCEIRO_BOLETO_NF', label: '💰 2ª Via de Boleto / Prorrogação / Nota Fiscal', defaultDept: 'FINANCEIRO' },
        { code: 'RASTREIO_TRANSPORTE', label: '🚚 Rastreio de Entrega / Transportadora / Coleta', defaultDept: 'LOGISTICA' },
        { code: 'CONTRATO_PEDIDO', label: '📄 Ajuste de Pedido / Proposta / Cadastro', defaultDept: 'BACKOFFICE' }
    ];

    const CALL_OUTCOMES = [
        { code: 'SELLER_ANSWERED', label: '🟢 Vendedor Atendeu o Cliente na Hora', shortBadge: '🟢 Atendeu na Recepção', penalty: false },
        { code: 'SELLER_BUSY_CALLBACK', label: '🟡 Não Atendeu / Ocupado (Retornar em 30 min)', shortBadge: '🟡 Retornar Ligação (30m)', penalty: false },
        { code: 'SELLER_ASKED_TRANSFER', label: '🔴 Pediu p/ Transferir s/ Falar c/ Cliente', shortBadge: '🔴 Mandou Transferir s/ Atender', penalty: true },
        { code: 'SELLER_ABSENT_COVERED', label: '🟣 Ausente / Férias (Cobertura Liderança)', shortBadge: '🟣 Férias/Externo (Coberto)', penalty: false },
        { code: 'DIRECT', label: '💬 Contato Direto / WhatsApp / Proativo', shortBadge: '💬 Direto / WhatsApp', penalty: false }
    ];

    // Fase 1 (Central da Recepção): Fatos físicos 100% neutros no monitor da Recepção,
    // permitindo à Diretoria separar cirurgicamente: Atendeu x Justificado x Não Atendeu x Recusou
    const RECEPTION_CALL_OUTCOMES = [
        { code: 'ANSWERED', label: 'Atendeu o cliente', shortLabel: 'Atendeu o cliente', mgmtCategory: 'ATENDEU' },
        { code: 'IN_ANOTHER_CALL', label: 'Em outra linha (ramal ocupado)', shortLabel: 'Em outra linha', mgmtCategory: 'JUSTIFICADO' },
        { code: 'RANG_NO_ANSWER', label: 'Chamou no ramal / Não atendeu', shortLabel: 'Chamou / Não atendeu', mgmtCategory: 'NAO_ATENDEU' },
        { code: 'PASSED_TO_SECTOR', label: 'Pediu p/ passar a outro setor', shortLabel: 'Pediu p/ passar a setor', mgmtCategory: 'RECUSOU' },
        { code: 'ASKED_TAKE_MESSAGE', label: 'Pediu p/ anotar recado', shortLabel: 'Pediu p/ anotar recado', mgmtCategory: 'RECUSOU' },
        { code: 'ABSENT_VACATION', label: 'Externo / Férias', shortLabel: 'Externo / Férias', mgmtCategory: 'JUSTIFICADO' }
    ];

    function normalizeCallOutcomeCode(rawCode) {
        const c = String(rawCode || '').trim();
        if (c === 'BUSY_MESSAGE') return 'RANG_NO_ANSWER';
        return RECEPTION_CALL_OUTCOMES.some((o) => o.code === c) ? c : 'ANSWERED';
    }

    const WALKIN_BOTTLENECK_REASONS = [
        'Aguardando confirmação / liberação no Financeiro',
        'Separando ou conferindo equipamento na Expedição',
        'Em triagem ou avaliação na Assistência Técnica',
        'Separando item no balcão de Peças',
        'Aguardando retorno do Vendedor no ramal'
    ];

    const OFFICIAL_SELLERS = [
        { name: 'Adriano Ordonho', email: 'vendas20@tecfag.com.br', division: 'Personnalité' },
        { name: 'Alex', email: 'vendas21@tecfag.com.br', division: 'Comercial' },
        { name: 'Beatriz Ribeiro', email: 'vendas7@tecfag.com.br', division: 'Máquinas' },
        { name: 'Déborah Rayane', email: 'vendas15@tecfag.com.br', division: 'Comercial' },
        { name: 'Denis Menezes', email: 'vendas1@tecfag.com.br', division: 'Personnalité' },
        { name: 'Denise Gomes', email: 'vendas16@tecfag.com.br', division: 'Máquinas' },
        { name: 'Diana Vieira', email: 'vendas14@tecfag.com.br', division: 'Personnalité' },
        { name: 'Evelyn Silveira', email: 'vendas22@tecfag.com.br', division: 'Máquinas' },
        { name: 'Guilherme Bertola', email: 'vendas18@tecfag.com.br', division: 'Peças/Máquinas' },
        { name: 'Jhordan Rueda', email: 'vendas4@tecfag.com.br', division: 'Personnalité' },
        { name: 'Keicy Cardoso', email: 'vendas21@tecfag.com.br', division: 'Comercial' },
        { name: 'Lucas Rosenvaldo', email: 'vendas19@tecfag.com.br', division: 'Personnalité' },
        { name: 'Marcelo Nardeli', email: 'vendas17@tecfag.com.br', division: 'Personnalité' },
        { name: 'Melissa Gomes', email: 'vendas3@tecfag.com.br', division: 'Máquinas' },
        { name: 'Pamela Titato', email: 'vendas8@tecfag.com.br', division: 'Personnalité' },
        { name: 'Victor Goes', email: 'vendas12@tecfag.com.br', division: 'Máquinas' },
        { name: 'Vinicius Vidotti (Gerente Comercial)', email: 'vendas9@tecfag.com.br', division: 'Gerência' }
    ];

    const PILOT_EMAIL_LOGIN_ALIASES = {
        'recepcao@tecfag.com.br': ['recepcao@tecfag.com.br', 'recepcao', 'roseli', 'rodeli', 'roseli@tecfag.com.br', 'rodeli@tecfag.com.br', 'portaria'],
        'recepcao': ['recepcao@tecfag.com.br', 'recepcao', 'roseli', 'rodeli', 'roseli@tecfag.com.br', 'rodeli@tecfag.com.br', 'portaria'],
        'roseli': ['recepcao@tecfag.com.br', 'recepcao', 'roseli', 'rodeli', 'roseli@tecfag.com.br', 'rodeli@tecfag.com.br'],
        'rodeli': ['recepcao@tecfag.com.br', 'recepcao', 'roseli', 'rodeli', 'roseli@tecfag.com.br', 'rodeli@tecfag.com.br'],
        'contato@tecfag.com.br': ['contato@tecfag.com.br', 'vendas6', 'patricia'],
        'vendas6': ['contato@tecfag.com.br', 'vendas6', 'patricia'],
        'vendas9@tecfag.com.br': ['vendas9@tecfag.com.br', 'vendas9', 'vinicius', 'comercial', 'gerente_comercial'],
        'vendas9': ['vendas9@tecfag.com.br', 'vendas9', 'vinicius', 'comercial', 'gerente_comercial'],
        'almoxarifado2@tecfag.com.br': ['almoxarifado2@tecfag.com.br', 'marcio'],
        'apoiocomercial3@tecfag.com.br': ['apoiocomercial3@tecfag.com.br', 'rafaela'],
        'financeiro3@tecfag.com.br': ['financeiro3@tecfag.com.br', 'fernanda'],
        'assistencia@tecfag.com.br': ['assistencia@tecfag.com.br', 'raiane'],
        'rh@tecfag.com.br': ['rh@tecfag.com.br', 'jerlayne', 'dho@tecfag.com.br', 'lerlayne'],
        'jerlayne': ['rh@tecfag.com.br', 'jerlayne', 'dho@tecfag.com.br', 'lerlayne'],
        'dho@tecfag.com.br': ['rh@tecfag.com.br', 'jerlayne', 'dho@tecfag.com.br', 'lerlayne']
    };

    function expandGuestAliases(list) {
        const out = new Set();
        (Array.isArray(list) ? list : []).forEach((raw) => {
            const k = String(raw || '').toLowerCase().trim();
            if (!k) return;
            out.add(k);
            if (PILOT_EMAIL_LOGIN_ALIASES[k]) {
                PILOT_EMAIL_LOGIN_ALIASES[k].forEach((a) => out.add(a));
            }
        });
        return [...out];
    }

    function cleanDigits(str) {
        return String(str || '').replace(/\D+/g, '');
    }

    function formatCnpjCpf(str) {
        const d = cleanDigits(str);
        if (d.length === 14) {
            return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
        }
        if (d.length === 11) {
            return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
        }
        return String(str || '').trim();
    }

    function normalizePhoneE164(str) {
        const d = cleanDigits(str);
        if (!d) return '';
        if (d.startsWith('55') && d.length >= 12) return '+' + d;
        if (d.length === 10 || d.length === 11) return '+55' + d;
        return '+' + d;
    }

    function normalizeStem(str) {
        return String(str || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toUpperCase()
            .trim();
    }

    function addHoursIso(baseDate, hours) {
        return new Date(baseDate.getTime() + hours * 3600 * 1000).toISOString();
    }

    function addMinutesIso(baseDate, mins) {
        return new Date(baseDate.getTime() + mins * 60 * 1000).toISOString();
    }

    // =========================================================================
    // BANCO SQLITE ISOLADO DO PILOTO (tecfag_voz_cliente_teste.db)
    // =========================================================================
    const voiceDb = new sqlite3.Database(VOICE_DB_PATH, (err) => {
        if (err) {
            console.error('[VOZ CLIENTE DB] Erro ao abrir banco isolado:', err.message);
        } else {
            console.log('[VOZ CLIENTE DB] Conectado ao banco piloto isolado:', VOICE_DB_PATH);
            initVoiceDatabase();
        }
    });

    const vRun = (sql, params = []) => new Promise((resolve, reject) => {
        voiceDb.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
    const vGet = (sql, params = []) => new Promise((resolve, reject) => {
        voiceDb.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
    });
    const vAll = (sql, params = []) => new Promise((resolve, reject) => {
        voiceDb.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });

    // Helpers 100% SOMENTE-LEITURA para consultar MRP principal e Peças
    const mrpReadAll = (sql, params = []) => new Promise((resolve) => {
        if (!mrpDb) return resolve([]);
        mrpDb.all(sql, params, (err, rows) => resolve(err ? [] : (rows || [])));
    });

    function partsReadAll(sql, params = []) {
        return new Promise((resolve) => {
            if (!fs.existsSync(PARTS_DB_PATH)) return resolve([]);
            const roDb = new sqlite3.Database(PARTS_DB_PATH, sqlite3.OPEN_READONLY, (openErr) => {
                if (openErr) return resolve([]);
                roDb.all(sql, params, (qErr, rows) => {
                    roDb.close(() => {});
                    resolve(qErr ? [] : (rows || []));
                });
            });
        });
    }

    let pilotGuestUsers = new Set();

    async function initVoiceDatabase() {
        try {
            await vRun('PRAGMA journal_mode = WAL');
            await vRun(`
                CREATE TABLE IF NOT EXISTS voice_pilot_settings (
                    setting_key TEXT PRIMARY KEY,
                    setting_val TEXT,
                    updated_at TEXT
                )
            `);

            await vRun(`
                CREATE TABLE IF NOT EXISTS voice_guide_feedback (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    author_username TEXT NOT NULL,
                    author_persona TEXT DEFAULT '',
                    message TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
            `);

            await vRun(`
                CREATE TABLE IF NOT EXISTS voice_tickets (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ticket_code TEXT UNIQUE NOT NULL,
                    stage INTEGER NOT NULL DEFAULT 1,
                    is_resolved INTEGER NOT NULL DEFAULT 0,
                    entry_channel TEXT NOT NULL DEFAULT 'WHATSAPP_DIRETO',
                    receptionist_name TEXT DEFAULT '',
                    call_outcome TEXT NOT NULL DEFAULT 'DIRECT',
                    callback_due_at TEXT DEFAULT '',
                    callback_completed_at TEXT DEFAULT '',
                    client_name TEXT NOT NULL,
                    client_cnpj TEXT DEFAULT '',
                    client_cnpj_clean TEXT DEFAULT '',
                    client_contact_name TEXT DEFAULT '',
                    client_phone TEXT DEFAULT '',
                    client_whatsapp_e164 TEXT DEFAULT '',
                    seller_name TEXT NOT NULL,
                    seller_email TEXT DEFAULT '',
                    request_topic TEXT NOT NULL DEFAULT 'PECA_REPOSICAO',
                    target_department TEXT NOT NULL DEFAULT 'PECAS',
                    urgency TEXT NOT NULL DEFAULT 'ROTINA',
                    machine_sku TEXT DEFAULT '',
                    machine_name TEXT DEFAULT '',
                    machine_serial TEXT DEFAULT '',
                    erp_order_or_nf TEXT DEFAULT '',
                    linked_mrp_ref TEXT DEFAULT '',
                    customer_question TEXT NOT NULL DEFAULT '',
                    seller_triage_notes TEXT DEFAULT '',
                    department_owner_name TEXT DEFAULT '',
                    department_response TEXT DEFAULT '',
                    whatsapp_ready_reply TEXT DEFAULT '',
                    client_informed_note TEXT DEFAULT '',
                    sla_due_at TEXT DEFAULT '',
                    next_followup_at TEXT DEFAULT '',
                    attachment_filename TEXT DEFAULT '',
                    attachment_original_name TEXT DEFAULT '',
                    tecfagchat_tenant_id TEXT DEFAULT 'tecfag',
                    tecfagchat_deal_id TEXT DEFAULT '',
                    tecfagchat_conversation_id TEXT DEFAULT '',
                    tecfagchat_contact_id TEXT DEFAULT '',
                    tecfagchat_account_id TEXT DEFAULT '',
                    tecfagchat_operator_id TEXT DEFAULT '',
                    timeline_json TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    resolved_at TEXT DEFAULT ''
                )
            `);

            // Migração segura p/ cobertura de férias mantendo vendedor titular da conta
            try { await vRun(`ALTER TABLE voice_tickets ADD COLUMN original_seller_name TEXT DEFAULT ''`); } catch (e) {}
            try { await vRun(`ALTER TABLE voice_tickets ADD COLUMN original_seller_email TEXT DEFAULT ''`); } catch (e) {}

            await vRun(`
                CREATE TABLE IF NOT EXISTS voice_vacation_rules (
                    absent_seller_name TEXT PRIMARY KEY,
                    absent_seller_email TEXT DEFAULT '',
                    covering_seller_name TEXT NOT NULL,
                    covering_seller_email TEXT DEFAULT '',
                    until_date TEXT DEFAULT '',
                    active INTEGER NOT NULL DEFAULT 1,
                    updated_by TEXT DEFAULT '',
                    updated_at TEXT NOT NULL
                )
            `);

            // =========================================================
            // TABELAS DO BALCÃO DA RECEPÇÃO (INTEGRADAS NO MESMO MÓDULO)
            // =========================================================
            await vRun(`
                CREATE TABLE IF NOT EXISTS reception_walkins (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    client_name TEXT NOT NULL,
                    client_cnpj TEXT DEFAULT '',
                    visitor_person_name TEXT DEFAULT '',
                    visit_purpose TEXT NOT NULL DEFAULT 'RETIRADA_PECA',
                    contract_or_order TEXT DEFAULT '',
                    machine_desc TEXT DEFAULT '',
                    assigned_area TEXT DEFAULT '',
                    seller_name TEXT DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'WAITING',
                    linked_ticket_id INTEGER DEFAULT 0,
                    notes TEXT DEFAULT '',
                    arrived_at TEXT NOT NULL,
                    departed_at TEXT DEFAULT '',
                    wait_minutes INTEGER DEFAULT 0,
                    created_by TEXT DEFAULT 'Recepção'
                )
            `);

            await vRun(`
                CREATE TABLE IF NOT EXISTS reception_deliveries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    category TEXT NOT NULL DEFAULT 'FEDEX_COMEX',
                    sender_or_carrier TEXT DEFAULT '',
                    description TEXT NOT NULL,
                    recipient_key TEXT NOT NULL DEFAULT 'DOCA_EXPEDICAO',
                    recipient_label TEXT DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'PENDING_PICKUP',
                    picked_up_by TEXT DEFAULT '',
                    received_at TEXT NOT NULL,
                    delivered_at TEXT DEFAULT '',
                    received_by TEXT DEFAULT 'Recepção'
                )
            `);

            await vRun(`
                CREATE TABLE IF NOT EXISTS reception_contacts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    category TEXT NOT NULL DEFAULT 'MANUTENCAO_PREDIAL',
                    name TEXT NOT NULL,
                    phone TEXT NOT NULL,
                    notes TEXT DEFAULT '',
                    updated_at TEXT NOT NULL
                )
            `);

            // Migração segura p/ motivo de espera presencial na Recepção (Fase 1 sem alertas falsos)
            try { await vRun(`ALTER TABLE reception_walkins ADD COLUMN bottleneck_reason TEXT DEFAULT ''`); } catch (e) {}

            // Tabela Fase 1: Registro rápido e neutro de ligações telefônicas na Recepção (5 segundos)
            await vRun(`
                CREATE TABLE IF NOT EXISTS reception_call_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    client_name TEXT NOT NULL,
                    client_cnpj TEXT DEFAULT '',
                    caller_info TEXT DEFAULT '',
                    seller_name TEXT NOT NULL,
                    topic_code TEXT NOT NULL DEFAULT 'PECA_REPOSICAO',
                    outcome_code TEXT NOT NULL DEFAULT 'ANSWERED',
                    passed_sector_code TEXT DEFAULT '',
                    target_type TEXT DEFAULT 'SELLER',
                    target_sector_code TEXT DEFAULT '',
                    account_seller_name TEXT DEFAULT '',
                    is_followup_complaint INTEGER DEFAULT 0,
                    covered_by_target TEXT DEFAULT '',
                    created_at TEXT NOT NULL,
                    created_by TEXT DEFAULT 'Recepção'
                )
            `);
            try { await vRun(`ALTER TABLE reception_call_logs ADD COLUMN target_type TEXT DEFAULT 'SELLER'`); } catch (e) {}
            try { await vRun(`ALTER TABLE reception_call_logs ADD COLUMN target_sector_code TEXT DEFAULT ''`); } catch (e) {}
            try { await vRun(`ALTER TABLE reception_call_logs ADD COLUMN account_seller_name TEXT DEFAULT ''`); } catch (e) {}
            try { await vRun(`ALTER TABLE reception_call_logs ADD COLUMN is_followup_complaint INTEGER DEFAULT 0`); } catch (e) {}
            try { await vRun(`ALTER TABLE reception_call_logs ADD COLUMN covered_by_target TEXT DEFAULT ''`); } catch (e) {}

            // Migração suave de cards antigos de 4 etapas para o novo fluxo enxuto de 3 etapas!
            const mig3Done = await vGet(`SELECT setting_val FROM voice_pilot_settings WHERE setting_key = 'migrated_3_stages_v2'`);
            if (!mig3Done) {
                // Etapa 4 antiga ("Avisar Cliente") vira Etapa 3; Etapa 3 antiga sem resposta ("Em Tratativa") junta na Etapa 2 ("Com o Setor")
                await vRun(`UPDATE voice_tickets SET stage = 3 WHERE stage >= 4`);
                await vRun(`UPDATE voice_tickets SET stage = 2 WHERE stage = 3 AND is_resolved = 0 AND TRIM(COALESCE(department_response, '')) = ''`);
                await vRun(
                    `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES ('migrated_3_stages_v2', '1', ?)`,
                    [new Date().toISOString()]
                );
            }

            const guestRow = await vGet(`SELECT setting_val FROM voice_pilot_settings WHERE setting_key = 'pilot_guest_users'`);
            if (guestRow && guestRow.setting_val) {
                try {
                    const parsed = JSON.parse(guestRow.setting_val);
                    if (Array.isArray(parsed)) {
                        pilotGuestUsers = new Set(expandGuestAliases(parsed));
                    }
                } catch (e) {}
            }

            const jerlayneSeeded = await vGet(`SELECT setting_val FROM voice_pilot_settings WHERE setting_key = 'jerlayne_pilot_seeded_v1'`);
            if (!jerlayneSeeded) {
                const mergedGuests = expandGuestAliases([...pilotGuestUsers, 'rh@tecfag.com.br']);
                pilotGuestUsers = new Set(mergedGuests);
                const nowIso = new Date().toISOString();
                await vRun(
                    `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES ('pilot_guest_users', ?, ?)`,
                    [JSON.stringify(mergedGuests), nowIso]
                );
                await vRun(
                    `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES ('jerlayne_pilot_seeded_v1', '1', ?)`,
                    [nowIso]
                );
            }

            const seeded = await vGet(`SELECT setting_val FROM voice_pilot_settings WHERE setting_key = 'initial_demo_seeded_v1'`);
            const countRow = await vGet(`SELECT COUNT(*) as cnt FROM voice_tickets`);
            if (!seeded && (!countRow || countRow.cnt === 0)) {
                await seedVoiceDemoScenarios();
                await vRun(
                    `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES ('initial_demo_seeded_v1', '1', ?)`,
                    [new Date().toISOString()]
                );
            }

            const recSeeded = await vGet(`SELECT setting_val FROM voice_pilot_settings WHERE setting_key = 'reception_desk_seeded_v1'`);
            if (!recSeeded) {
                await seedReceptionDeskDefaults();
                await vRun(
                    `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES ('reception_desk_seeded_v1', '1', ?)`,
                    [new Date().toISOString()]
                );
            }

            const callsSeeded = await vGet(`SELECT setting_val FROM voice_pilot_settings WHERE setting_key = 'reception_calls_seeded_v1'`);
            if (!callsSeeded) {
                await seedReceptionCallLogsDefaults();
                await vRun(
                    `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES ('reception_calls_seeded_v1', '1', ?)`,
                    [new Date().toISOString()]
                );
            }

            const wkRefreshed = await vGet(`SELECT setting_val FROM voice_pilot_settings WHERE setting_key = 'reception_demo_walkin_refreshed_v1'`);
            if (!wkRefreshed) {
                await vRun(
                    `UPDATE reception_walkins SET arrived_at = ? WHERE client_name = 'PANIFICADORA SABOR DO TRIGO LTDA' AND status <> 'COMPLETED'`,
                    [addMinutesIso(new Date(), -19)]
                );
                await vRun(
                    `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES ('reception_demo_walkin_refreshed_v1', '1', ?)`,
                    [new Date().toISOString()]
                );
            }

            const migPabx6 = await vGet(`SELECT setting_val FROM voice_pilot_settings WHERE setting_key = 'migrated_pabx_6_outcomes_v1'`);
            if (!migPabx6) {
                await vRun(`UPDATE reception_call_logs SET outcome_code = 'RANG_NO_ANSWER' WHERE outcome_code = 'BUSY_MESSAGE'`);
                const cRow = await vGet(`SELECT COUNT(*) as cnt FROM reception_call_logs`);
                if (cRow && cRow.cnt >= 8 && cRow.cnt <= 10) {
                    const now = new Date();
                    await vRun(
                        `INSERT INTO reception_call_logs (client_name, client_cnpj, caller_info, seller_name, topic_code, outcome_code, passed_sector_code, created_at, created_by)
                         VALUES (?, ?, ?, ?, ?, ?, '', ?, 'Recepção')`,
                        ['METALÚRGICA VALE DO AÇO LTDA', '24.771.090/0001-11', 'Eng. Carlos • (19) 99210-3344', 'Victor Goes', 'PECA_REPOSICAO', 'ASKED_TAKE_MESSAGE', addMinutesIso(now, -55)]
                    );
                    await vRun(
                        `INSERT INTO reception_call_logs (client_name, client_cnpj, caller_info, seller_name, topic_code, outcome_code, passed_sector_code, created_at, created_by)
                         VALUES (?, ?, ?, ?, ?, ?, '', ?, 'Recepção')`,
                        ['COOPERATIVA AGRO INDUSTRIAL SUL', '11.409.882/0001-55', 'Fernanda (Compras)', 'Beatriz Ribeiro', 'CONTRATO_PEDIDO', 'IN_ANOTHER_CALL', addMinutesIso(now, -92)]
                    );
                }
                await vRun(
                    `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES ('migrated_pabx_6_outcomes_v1', '1', ?)`,
                    [new Date().toISOString()]
                );
            }
        } catch (err) {
            console.error('[VOZ CLIENTE DB] Erro ao inicializar tabelas:', err.message);
        }
    }

    function isReceptionAccountUsername(rawUsername) {
        const u = String(rawUsername || '').toLowerCase().trim();
        return u.includes('recep') || u.includes('portaria') || u.includes('telefon') || u.includes('rodeli') || u.includes('roseli');
    }

    function isSuperAdminUser(user) {
        if (!user) return false;
        const u = String(user.username || '').toLowerCase().trim();
        if (isReceptionAccountUsername(u)) return false;
        const r = String(user.role || '').toUpperCase().trim();
        return u === 'admin' || u === 'gilson' || u === 'gilson@tecfag.com.br' || r === 'ALL' || r === 'ADMIN';
    }

    function canManageVacations(user) {
        if (!user) return false;
        const u = String(user.username || '').toLowerCase().trim();
        if (isReceptionAccountUsername(u)) return false;
        if (isSuperAdminUser(user)) return true;
        const r = String(user.role || '').toUpperCase().trim();
        return (
            u === 'vendas9' ||
            u === 'vendas9@tecfag.com.br' ||
            u.includes('vinicius') ||
            u.includes('jerlayne') ||
            u.startsWith('dho') ||
            u.startsWith('rh@') ||
            r === 'RH' ||
            r === 'GERENTE' ||
            r === 'GERENTE_COMERCIAL' ||
            r === 'DIRETOR'
        );
    }

    async function getActiveVacationRules() {
        try {
            const todayIso = new Date().toISOString().slice(0, 10);
            const rows = await vAll(`SELECT * FROM voice_vacation_rules WHERE active = 1 ORDER BY absent_seller_name ASC`);
            const active = [];
            for (const r of rows) {
                if (r.until_date && r.until_date < todayIso) {
                    // Regra de férias já vencida — encerra automaticamente
                    await vRun(`DELETE FROM voice_vacation_rules WHERE absent_seller_name = ?`, [r.absent_seller_name]);
                } else {
                    active.push(r);
                }
            }
            return active;
        } catch (e) {
            return [];
        }
    }

    function detectUserGuidePersona(user) {
        const u = String((user && user.username) || '').toLowerCase().trim();
        if (isSuperAdminUser(user)) {
            return { persona: 'GESTAO', greetingName: 'Gilson', roleBadge: 'Diretoria & Gestão' };
        }
        if (u === 'vendas9' || u === 'vendas9@tecfag.com.br' || u.includes('vinicius')) {
            return { persona: 'GESTAO', greetingName: 'Vinícius', roleBadge: 'Gerência Comercial' };
        }
        if (u.includes('recep') || u.includes('portaria') || u.includes('telefon') || u.includes('rodeli') || u.includes('roseli')) {
            const gName = (u.includes('rodeli') || u.includes('roseli')) ? 'Roseli' : 'Recepção';
            return { persona: 'RECEPCAO', greetingName: gName, roleBadge: 'Recepção & Atendimento' };
        }
        if (u === 'adm@tecfag.com.br' || u.includes('jhenifer')) {
            return { persona: 'SETOR', greetingName: 'Jhenifer', roleBadge: 'Importação & Comex' };
        }
        if (u.includes('jerlayne') || u.startsWith('dho') || u.startsWith('rh@')) {
            return { persona: 'GESTAO', greetingName: 'Jerlayne', roleBadge: 'Gestão DHO & Recepção' };
        }
        if (u === 'contato@tecfag.com.br' || u === 'vendas6' || u.includes('patricia')) {
            return { persona: 'SETOR', greetingName: 'Patrícia', roleBadge: 'Pós-Venda & Assistência' };
        }
        if (u.startsWith('assistencia') || u.includes('raiane')) {
            return { persona: 'SETOR', greetingName: 'Raiane', roleBadge: 'Assistência Técnica' };
        }
        if (u.startsWith('financeiro') || u.includes('fernanda')) {
            return { persona: 'SETOR', greetingName: 'Fernanda', roleBadge: 'Financeiro & Faturamento' };
        }
        if (u.startsWith('apoiocomercial') || u.includes('rafaela')) {
            return { persona: 'SETOR', greetingName: 'Rafaela', roleBadge: 'Back Office Comercial' };
        }
        if (u.startsWith('almoxarifado') || u.includes('marcio')) {
            return { persona: 'SETOR', greetingName: 'Márcio', roleBadge: 'Logística & Estoque' };
        }
        if (u.startsWith('projetos') || u.includes('fernando')) {
            return { persona: 'SETOR', greetingName: 'Fernando', roleBadge: 'Engenharia & Projetos' };
        }
        const matchedSeller = OFFICIAL_SELLERS.find((s) =>
            s.email.toLowerCase() === u || s.email.toLowerCase().split('@')[0] === u
        );
        if (matchedSeller) {
            const first = matchedSeller.name.split(/\s+/)[0];
            return { persona: 'VENDEDOR', greetingName: first, roleBadge: 'Consultor Comercial' };
        }
        const fallbackName = u ? (u.split('@')[0].charAt(0).toUpperCase() + u.split('@')[0].slice(1)) : 'Equipe';
        return { persona: 'VENDEDOR', greetingName: fallbackName, roleBadge: 'Consultor Comercial' };
    }

    async function getEfficiencyCounters() {
        try {
            const row = await vGet(`SELECT setting_val FROM voice_pilot_settings WHERE setting_key = 'efficiency_counters_v1'`);
            if (row && row.setting_val) {
                const parsed = JSON.parse(row.setting_val);
                return {
                    raiox_runs: Number(parsed.raiox_runs) || 0,
                    scripts_copied: Number(parsed.scripts_copied) || 0,
                    tours_completed: Number(parsed.tours_completed) || 0
                };
            }
        } catch (e) {}
        return { raiox_runs: 0, scripts_copied: 0, tours_completed: 0 };
    }

    async function incrementEfficiencyCounter(field) {
        const cur = await getEfficiencyCounters();
        if (Object.prototype.hasOwnProperty.call(cur, field)) {
            cur[field] = (Number(cur[field]) || 0) + 1;
            await vRun(
                `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES ('efficiency_counters_v1', ?, ?)`,
                [JSON.stringify(cur), new Date().toISOString()]
            );
        }
        return cur;
    }

    function computeEfficiencyStats(tickets, counters) {
        const list = Array.isArray(tickets) ? tickets : [];
        const c = counters || { raiox_runs: 0, scripts_copied: 0, tours_completed: 0 };
        const structuredDispatches = list.filter((t) => Number(t.stage) >= 2 || !!t.is_resolved).length;
        const linkedRaioXCount = list.filter((t) => String(t.linked_mrp_ref || '').trim().length > 0).length;
        const totalRaioX = Math.max(linkedRaioXCount, linkedRaioXCount + (Number(c.raiox_runs) || 0));
        const totalScripts = Math.max(list.filter((t) => !!t.is_resolved).length, (Number(c.scripts_copied) || 0) + list.filter((t) => !!t.is_resolved).length);
        const totalMinutesSaved = (totalRaioX * 5) + (structuredDispatches * 6) + (totalScripts * 3);
        return {
            raiox_queries: totalRaioX,
            structured_dispatches: structuredDispatches,
            scripts_copied: totalScripts,
            tours_completed: Number(c.tours_completed) || 0,
            total_actions_automated: totalRaioX + structuredDispatches + totalScripts,
            total_minutes_saved: totalMinutesSaved
        };
    }

    function canAccessVoicePilot(user) {
        if (!user) return false;
        if (isSuperAdminUser(user)) return true;
        const u = String(user.username || '').toLowerCase().trim();
        return pilotGuestUsers.has(u);
    }

    function requireVoicePilotAccess(req, res, next) {
        if (!canAccessVoicePilot(req.user)) {
            return res.status(403).json({
                error: 'Ambiente Piloto Restrito ("Eu Sou Sua Voz Aqui"): visível apenas para a Diretoria (Gilson) e líderes convidados para validação.'
            });
        }
        next();
    }

    // =========================================================================
    // COPILOTO DE ARGUMENTOS COMERCIAIS & MENSAGEM PRONTA P/ WHATSAPP
    // (100% blindado contra exposição de fornecedores, invoices e preços FOB)
    // =========================================================================
    function stripWhatsappDecorations(str) {
        return String(str || '')
            .replace(/[*_~`]/g, '')
            .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]/gu, '')
            .replace(/[ \t]{2,}/g, ' ')
            .trim();
    }

    function generateCommercialArguments({
        topic,
        clientName,
        clientContactName,
        machineName,
        machineSku,
        sellerName,
        originalSellerName,
        mrpContextSummary,
        departmentResponse
    }) {
        const contactFirst = String(clientContactName || '').split(/[\s(•/-]+/)[0].trim();
        const rawClientFirst = String(clientName || 'Cliente').trim().split(/\s+/)[0];
        const rawPick = (contactFirst && contactFirst.length >= 2 && !/^\d/.test(contactFirst)) ? contactFirst : rawClientFirst;
        const firstNameClient = (rawPick.length > 3 && rawPick === rawPick.toUpperCase())
            ? (rawPick.charAt(0).toUpperCase() + rawPick.slice(1).toLowerCase())
            : rawPick;

        const equipLabel = stripWhatsappDecorations([machineName, machineSku ? `(${machineSku})` : ''].filter(Boolean).join(' ')) || 'seu equipamento';
        const sellerShort = stripWhatsappDecorations(String(sellerName || 'seu consultor Tecfag').split('(')[0]);
        const origShort = stripWhatsappDecorations(String(originalSellerName || '').split('(')[0]);
        const coverNote = (origShort && origShort !== sellerShort)
            ? ` (estou cuidando pessoalmente do seu atendimento durante as férias de ${origShort})`
            : '';
        const cleanDeptResp = stripWhatsappDecorations(departmentResponse);
        const cleanMrpCtx = stripWhatsappDecorations(mrpContextSummary);

        const scripts = {
            PRAZO_ATRASO_MAQUINA: {
                postureTitle: 'Postura Comercial: Transparência Aduaneira/Logística + Data de Próximo Retorno',
                dontDo: 'Nunca "chute" uma data para encerrar a ligação nem culpe setores internos.',
                phoneScript: `"Compreendo perfeitamente sua programação de produção. Consultei agora em tempo real nosso painel logístico: ${cleanMrpCtx || `o equipamento ${equipLabel} encontra-se em etapa externa obrigatória de trânsito/desembaraço internacional`}. Eu assumi pessoalmente o monitoramento desse lote no meu painel e já deixei agendado para te atualizar preventivamente sem você precisar ligar cobrando."`,
                whatsappMessage: `Olá, ${firstNameClient}! Aqui é ${sellerShort}, da Tecfag${coverNote}.\n\nConforme conversamos, verifiquei agora a posição atualizada de ${equipLabel}:\nStatus atual: ${cleanDeptResp || cleanMrpCtx || 'Em trânsito logístico / liberação aduaneira monitorada pela nossa equipe.'}\n\nEu sou o seu ponto focal aqui dentro da Tecfag e deixei um alerta ativo na minha agenda para te posicionar de cada avanço até a entrega na sua fábrica. Qualquer dúvida, pode falar direto comigo.`
            },
            PECA_REPOSICAO: {
                postureTitle: 'Postura Comercial: Prioridade de Produção + Rastreio de Remessa',
                dontDo: 'Não mande o cliente ligar sozinho para o setor de Peças — assuma a ponte!',
                phoneScript: `"Já localizei seu cadastro aqui no sistema. ${cleanMrpCtx ? `Vi aqui que ${cleanMrpCtx}.` : `Vou acionar agora mesmo nossa equipe de Peças & Reposição para confirmar disponibilidade imediata em prateleira ou a remessa expressa para ${equipLabel}.`} Fique tranquilo que eu mesmo estou cobrando internamente e te dou o retorno exato ainda dentro do nosso prazo de prioridade."`,
                whatsappMessage: `Olá, ${firstNameClient}! Aqui é ${sellerShort}, da Tecfag${coverNote}.\n\nJá estou cuidando pessoalmente da sua solicitação de peça para ${equipLabel}:\nPosicionamento: ${cleanDeptResp || cleanMrpCtx || 'Acionei nossa equipe de Peças com prioridade para confirmar saldo físico e previsão exata de chegada.'}\n\nSigo acompanhando internamente por aqui e te aviso assim que tivermos o próximo passo.`
            },
            DIFICULDADE_USO_TECNICA: {
                postureTitle: 'Postura Comercial: Acolhimento Imediato + Triagem Rápida em Vídeo (15s)',
                dontDo: 'Não prometa visita presencial precipitada nem diga "isso é só com a assistência".',
                phoneScript: `"Entendi exatamente o que está acontecendo na sua linha com ${equipLabel}. Para ganharmos velocidade máxima, me envie agora no meu WhatsApp um vídeo curto de 15 segundos mostrando o painel/regulagem e me confirme se a alimentação elétrica (e pressão de ar, se aplicável) está estável. Eu já estou abrindo prioridade direto com nossa liderança técnica e acompanho com você até a máquina rodar 100%."`,
                whatsappMessage: `Olá, ${firstNameClient}! Aqui é ${sellerShort}, da Tecfag${coverNote}.\n\nSobre o funcionamento de ${equipLabel}:\nOrientação Técnica: ${cleanDeptResp || 'Já abri atendimento prioritário com nossa liderança de Pós-Venda e Assistência Técnica. Se puder me responder aqui com um vídeo curto (15s) do ponto da máquina em operação, agilizamos o diagnóstico na hora.'}\n\nEstou acompanhando de perto com a nossa equipe técnica até resolvermos 100%.`
            },
            FINANCEIRO_BOLETO_NF: {
                postureTitle: 'Postura Comercial: Agilidade Sem Burocracia com o Financeiro',
                dontDo: 'Não transfira o cliente às cegas para fila telefônica do Financeiro.',
                phoneScript: `"Pode deixar comigo! Já registrei aqui sua solicitação financeira com prazo prioritário direto para a nossa coordenação de Faturamento/Financeiro no ERP. Assim que gerarem o documento/confirmação, eu mesmo confiro e já te encaminho no seu WhatsApp e e-mail."`,
                whatsappMessage: `Olá, ${firstNameClient}! Aqui é ${sellerShort}, da Tecfag${coverNote}.\n\nSobre sua solicitação financeira/fiscal:\nRetorno: ${cleanDeptResp || 'Já direcionei com prioridade ao nosso departamento Financeiro e te envio o documento/confirmação por aqui assim que emitido.'}\n\nConte comigo para o que precisar.`
            },
            RASTREIO_TRANSPORTE: {
                postureTitle: 'Postura Comercial: Posição Clara de Coleta e Rota de Entrega',
                dontDo: 'Não deixe o cliente apenas com o número da NF sem verificar com a Expedição.',
                phoneScript: `"Já acionei nossa liderança de Expedição/Logística para rastrear junto à transportadora a posição atualizada da sua entrega. Assim que confirmarem a rota/previsão na sua cidade, eu te passo imediatamente por mensagem."`,
                whatsappMessage: `Olá, ${firstNameClient}! Aqui é ${sellerShort}, da Tecfag${coverNote}.\n\nSeguem as informações atualizadas sobre o transporte de ${equipLabel}:\nStatus de Entrega: ${cleanDeptResp || cleanMrpCtx || 'Nossa equipe de Logística já está rastreando a posição exata junto à transportadora e te atualizo em seguida.'}\n\nPermaneço à disposição.`
            },
            CONTRATO_PEDIDO: {
                postureTitle: 'Postura Comercial: Alinhamento Documental Rápido via Back Office',
                dontDo: 'Não deixe pendência cadastral travar o faturamento do cliente sem retorno.',
                phoneScript: `"Já anotei todos os detalhes e acionei nosso Back Office Comercial para ajustar/validar a documentação do seu pedido com prioridade. Eu mesmo acompanho a liberação e te confirmo por mensagem."`,
                whatsappMessage: `Olá, ${firstNameClient}! Aqui é ${sellerShort}, da Tecfag${coverNote}.\n\nAtualização do seu pedido: ${cleanDeptResp || 'Nosso Back Office Comercial já está processando sua solicitação e te confirmo a conclusão na sequência.'}\n\nQualquer dúvida, estou por aqui.`
            }
        };

        return scripts[topic] || scripts.PECA_REPOSICAO;
    }

    // =========================================================================
    // MOTOR "RAIO-X DO CLIENTE EM 3 SEGUNDOS" (CRUZA AS ABAS DO MRP EM READ-ONLY)
    // 100% BLINDADO: NUNCA RETORNA NOME DE FORNECEDOR, INVOICE DE FÁBRICA OU FOB!
    // =========================================================================
    function translateProjectPhaseCustomerSafe(fase) {
        const map = {
            1: 'Fase 1 — Qualificação & Escopo Técnico',
            2: 'Fase 2 — Engenharia & Definição de Layout',
            3: 'Fase 3 — Proposta Técnica em Validação',
            4: 'Fase 4 — Pedido Confirmado / Preparação Industrial',
            5: 'Fase 5 — Em Fabricação & Testes c/ Amostras',
            6: 'Fase 6 — Pronto p/ Embarque Internacional',
            7: 'Fase 7 — Em Trânsito Internacional / Desembaraço Brasil',
            8: 'Fase 8 — Na Tecfag: Oficina, Adequação NR12 & Teste SAT',
            9: 'Fase 9 — Expedição & Entrega Técnica no Cliente',
            10: 'Fase 10 — Projeto Entregue & Start Concluído'
        };
        return map[Number(fase)] || `Fase ${fase}`;
    }

    function translateStockStageCustomerSafe(stage) {
        const s = String(stage || '').toUpperCase();
        if (s.includes('EADI')) return '📦 Disponível no Porto Seco (EADI Bauru — Pronto p/ Nacionalizar)';
        if (s.includes('DOCA') || s.includes('CONCLUID') || s.includes('ENTREGUE')) return '✅ Recebido na Matriz Tecfag';
        if (s.includes('PORTO') || s.includes('DESEMBARAC')) return '🛃 No Brasil — Em Desembaraço Aduaneiro';
        if (s.includes('NAVIO') || s.includes('TRANSITO') || s.includes('EMBARC')) return '🚢 Embarcado / Em Trânsito Internacional';
        if (s.includes('PACKING')) return '📦 Produção Concluída — Preparando Embarque';
        if (s.includes('FABRICA')) return '🏭 Em Fabricação Programada';
        return '📋 Lote Programado em Reposição';
    }

    function translatePartsStageShort(stage) {
        const s = String(stage || '').toUpperCase();
        if (s.includes('1_')) return { short: 'Triagem Técnica', color: '#38bdf8' };
        if (s.includes('2_')) return { short: 'Em Cotação', color: '#a855f7' };
        if (s.includes('3_')) return { short: 'Orçamento Pronto', color: '#f59e0b' };
        if (s.includes('4_')) return { short: 'Pedido Aprovado', color: '#06b6d4' };
        if (s.includes('5_')) return { short: 'Peça em Trânsito', color: '#10b981' };
        if (s.includes('6_') || s.includes('CONCLU')) return { short: 'Concluído', color: '#64748b' };
        return { short: stage || 'Em Andamento', color: '#94a3b8' };
    }

    function translateStockStageShort(stage) {
        const s = String(stage || '').toUpperCase();
        if (s.includes('EADI')) return { short: 'No EADI Bauru', color: '#10b981' };
        if (s.includes('PORTO') || s.includes('DESEMBARAC')) return { short: 'Em Desembaraço', color: '#f59e0b' };
        if (s.includes('NAVIO') || s.includes('TRANSITO') || s.includes('EMBARC')) return { short: 'Em Trânsito Marítimo', color: '#38bdf8' };
        if (s.includes('PACKING')) return { short: 'Pronto p/ Embarque', color: '#a855f7' };
        if (s.includes('FABRICA')) return { short: 'Em Fabricação', color: '#94a3b8' };
        return { short: 'Em Reposição', color: '#94a3b8' };
    }

    async function runCustomerRaioX(input) {
        const opts = (typeof input === 'string') ? { q: input } : (input || {});
        const rawTerms = [opts.q, opts.client, opts.sku, opts.machine, opts.ref]
            .map((x) => String(x || '').trim())
            .filter((x) => x.length >= 2);
        const uniqueTerms = [...new Set(rawTerms)];
        const primaryLabel = uniqueTerms.join(' • ');

        if (!uniqueTerms.length) {
            return { query: '', projects: [], transit_and_eadi: [], spare_parts: [], technical_guides: [], blindSpotsNote: [] };
        }

        const clientAndRefTerms = [opts.client, opts.ref, opts.q, opts.sku].map((x) => String(x || '').trim()).filter((x) => x.length >= 2);
        const machineTerms = [opts.sku, opts.machine, opts.q, opts.ref].map((x) => String(x || '').trim()).filter((x) => x.length >= 2);

        // 1) Projetos no MRP (projects) — SEM expor fornecedor chinês nem valores FOB
        const projMap = new Map();
        for (const term of clientAndRefTerms.slice(0, 3)) {
            const tLike = `%${term}%`;
            const rows = await mrpReadAll(
                `SELECT * FROM projects
                 WHERE (UPPER(client) LIKE UPPER(?) OR UPPER(code) LIKE UPPER(?) OR UPPER(sku) LIKE UPPER(?) OR UPPER(COALESCE(project_name, '')) LIKE UPPER(?))
                 ORDER BY lastUpdate DESC LIMIT 8`,
                [tLike, tLike, tLike, tLike]
            );
            rows.filter((r) =>
                !r.is_archived &&
                Number(r.fase || 1) < 10 &&
                !String(r.motivoPerda || '').trim() &&
                String(r.validation_status || '').toUpperCase() !== 'CANCELADO'
            ).forEach((r) => { if (!projMap.has(r.code)) projMap.set(r.code, r); });
        }
        const safeProjects = [...projMap.values()].slice(0, 6).map((p) => {
            let etaDelivery = p.import_eta_warehouse_date || p.import_eta_port_date || '';
            try {
                const pr = JSON.parse(p.prazos || '{}');
                etaDelivery = pr.entregaCliente || pr.chegadaTecfag || pr.embarque || etaDelivery;
            } catch (e) {}
            let sellerNames = '';
            try {
                const sArr = JSON.parse(p.sellers_json || '[]');
                if (Array.isArray(sArr) && sArr.length) {
                    sellerNames = sArr.map((s) => (typeof s === 'string' ? s : s.name)).filter(Boolean).join(', ');
                }
            } catch (e) {}
            return {
                project_code: p.code,
                client_name: p.client,
                client_cnpj: p.cnpj || '',
                machine_summary: p.project_name ? `${p.project_name} (${p.sku})` : p.sku,
                phase_number: p.fase,
                phase_label: translateProjectPhaseCustomerSafe(p.fase),
                engineer_pm: p.pm || 'Engenharia Tecfag',
                seller_name: sellerNames,
                eta_reference: etaDelivery || 'Consultar cronograma da fase',
                last_update: p.lastUpdate || ''
            };
        });

        // 2) Máquinas em Trânsito & Saldo no Porto Seco EADI Bauru (stock_order_items + stock_orders)
        // ZERO supplier_name, ZERO invoice_number, ZERO unit_price_fob!
        const stockMap = new Map();
        for (const term of [...new Set([...machineTerms, ...clientAndRefTerms])].slice(0, 3)) {
            const tLike = `%${term}%`;
            const rows = await mrpReadAll(
                `SELECT i.id as item_id, i.sku, i.description, i.qty_ordered, i.qty_shipped,
                        o.stage, o.eta_port_date, o.eta_warehouse_date, o.transport_mode, o.courier_service, o.project_code, o.client_name,
                        COALESCE((SELECT SUM(ci.qty_cleared) FROM stock_eadi_clearance_items ci WHERE ci.order_item_id = i.id), 0) as qty_cleared
                 FROM stock_order_items i
                 JOIN stock_orders o ON o.id = i.order_id
                 WHERE (UPPER(i.sku) LIKE UPPER(?) OR UPPER(i.description) LIKE UPPER(?) OR UPPER(COALESCE(o.project_code, '')) LIKE UPPER(?) OR UPPER(COALESCE(o.client_name, '')) LIKE UPPER(?))
                   AND UPPER(COALESCE(o.stage, '')) NOT IN ('CANCELADO', 'CONCLUIDO', 'CONCLUÍDO', 'DOCA', 'ENTREGUE')
                 ORDER BY o.id DESC LIMIT 8`,
                [tLike, tLike, tLike, tLike]
            );
            rows.forEach((r) => { if (!stockMap.has(r.item_id)) stockMap.set(r.item_id, r); });
        }
        const safeTransitAndEadi = [...stockMap.values()].map((r) => {
            const baseQty = Number(r.qty_shipped) > 0 ? Number(r.qty_shipped) : Number(r.qty_ordered) || 0;
            const cleared = Number(r.qty_cleared) || 0;
            const isEadi = String(r.stage || '').toUpperCase().includes('EADI');
            const availableQty = isEadi ? Math.max(0, baseQty - cleared) : baseQty;
            const modeUpper = `${r.transport_mode || ''} ${r.courier_service || ''}`.toUpperCase();
            const stInfo = translateStockStageShort(r.stage);
            return {
                sku: r.sku,
                description: r.description || r.sku,
                logistics_status: translateStockStageCustomerSafe(r.stage),
                short_stage: stInfo.short,
                stage_color: stInfo.color,
                is_eadi_ready: isEadi && availableQty > 0,
                available_qty: availableQty,
                modality: modeUpper.includes('FEDEX') || modeUpper.includes('AEREO') || modeUpper.includes('COURIER')
                    ? '✈️ Aéreo Express'
                    : '🚢 Marítimo',
                eta_forecast: r.eta_warehouse_date || r.eta_port_date || 'Em atualização logística',
                destination_tag: r.project_code ? `Vinculado ao Projeto ${r.project_code}${r.client_name ? ' (' + r.client_name + ')' : ''}` : 'Reposição de Estoque Tecfag'
            };
        }).filter((x) => x.available_qty > 0).slice(0, 8);

        // 3) Solicitações de Peças ATIVAS (tecfag_pecas.db — SOL-PEC) em modo 100% READ-ONLY, ocultando concluídas/canceladas e sem códigos internos poluídos
        const partsMap = new Map();
        for (const term of [...new Set([...clientAndRefTerms, ...machineTerms])].slice(0, 3)) {
            const tLike = `%${term}%`;
            const rows = await partsReadAll(
                `SELECT r.id, r.req_code, r.stage, r.urgency, r.client_name, r.machine_sku, r.machine_name, r.created_at,
                        GROUP_CONCAT(
                            CASE
                                WHEN i.qty IS NULL OR i.qty <= 0 THEN i.part_name_pt
                                ELSE CAST(CAST(ROUND(i.qty) AS INTEGER) AS TEXT) || ' un. ' || i.part_name_pt
                            END,
                            ' + '
                        ) as items_summary
                 FROM parts_requests r
                 LEFT JOIN parts_request_items i ON i.request_id = r.id
                 WHERE UPPER(COALESCE(r.stage, '')) NOT LIKE '%CONCLU%'
                   AND UPPER(COALESCE(r.stage, '')) NOT LIKE '%CANCEL%'
                   AND UPPER(COALESCE(r.stage, '')) NOT LIKE '6_%'
                   AND (
                        UPPER(r.client_name) LIKE UPPER(?)
                        OR UPPER(r.req_code) LIKE UPPER(?)
                        OR UPPER(COALESCE(r.machine_sku, '')) LIKE UPPER(?)
                        OR UPPER(COALESCE(r.machine_name, '')) LIKE UPPER(?)
                        OR EXISTS (
                            SELECT 1 FROM parts_request_items pi
                            WHERE pi.request_id = r.id AND (UPPER(pi.part_name_pt) LIKE UPPER(?) OR UPPER(COALESCE(pi.erp_sku, '')) LIKE UPPER(?))
                        )
                   )
                 GROUP BY r.id
                 ORDER BY r.id DESC LIMIT 10`,
                [tLike, tLike, tLike, tLike, tLike, tLike]
            );
            rows.forEach((r) => { if (!partsMap.has(r.req_code)) partsMap.set(r.req_code, r); });
        }
        const safeParts = [...partsMap.values()].slice(0, 10).map((pr) => {
            const stInfo = translatePartsStageShort(pr.stage);
            const shortMachine = String(pr.machine_name || '').split('-')[0].trim() || pr.machine_sku || '';
            return {
                req_code: pr.req_code,
                client_name: pr.client_name,
                stage_label: stInfo.short,
                short_stage: stInfo.short,
                stage_color: stInfo.color,
                urgency: pr.urgency,
                machine_short: shortMachine,
                machine_label: [pr.machine_name, pr.machine_sku].filter(Boolean).join(' • ') || 'Peça avulsa',
                items_summary: pr.items_summary || 'Peça em identificação técnica'
            };
        });

        // 4) Guia de Triagem Rápida dos 65 Checklists Técnicos Oficiais + Catálogo de SKUs
        const templates = getOfficialChecklists();
        const matchedTemplates = [];
        const seenTplIds = new Set();
        for (const mTerm of machineTerms) {
            const mNorm = normalizeStem(mTerm);
            const mCompact = mNorm.replace(/[^A-Z0-9]/g, '');
            if (mCompact.length < 2) continue;
            for (const tpl of templates) {
                if (seenTplIds.has(tpl.id)) continue;
                const hay = normalizeStem(`${tpl.category} ${tpl.fileTitle} ${(tpl.modelTokens || []).join(' ')}`);
                const tokenHit = (tpl.modelTokens || []).some((tok) => {
                    const c = String(tok || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
                    return c.length >= 3 && (mCompact.includes(c) || c.includes(mCompact));
                });
                if (tokenHit || hay.includes(mNorm)) {
                    seenTplIds.add(tpl.id);
                    const infraExamples = [];
                    (tpl.sections || []).forEach((sec) => {
                        if (Array.isArray(sec.examples)) {
                            sec.examples.forEach((ex) => {
                                if (infraExamples.length < 4) infraExamples.push(ex);
                            });
                        }
                    });
                    matchedTemplates.push({
                        template_id: tpl.id,
                        category: tpl.category,
                        title: tpl.fileTitle,
                        requires_compressed_air: !!tpl.hasCompressedAir,
                        triage_questions: [
                            tpl.hasCompressedAir
                                ? '💨 Confira c/ o cliente: o compressor está mantendo pressão constante (mín. 6 bar) sem queda durante o ciclo?'
                                : '⚡ Confira c/ o cliente: a tensão da tomada está estável na voltagem nominal da máquina (220V/380V) sem oscilação?',
                            '🎥 Peça ao cliente um vídeo curto de 15 segundos no WhatsApp mostrando o sintoma exato e o painel da máquina.',
                            '🏷️ Confirme o Nº de Série na plaqueta lateral da máquina (para checarmos garantia no NEXT ONE).'
                        ],
                        engineering_specs: infraExamples
                    });
                    if (matchedTemplates.length >= 2) break;
                }
            }
            if (matchedTemplates.length >= 2) break;
        }

        // Resumo automático p/ alimentar o Copiloto de Argumentos
        let autoContext = '';
        if (safeProjects.length > 0) {
            const p0 = safeProjects[0];
            autoContext = `seu projeto ${p0.project_code} (${p0.machine_summary}) encontra-se na ${p0.phase_label}${p0.eta_reference ? ` (${p0.eta_reference})` : ''}`;
        } else if (safeParts.length > 0) {
            const sp0 = safeParts[0];
            autoContext = `a solicitação ${sp0.req_code} (${sp0.items_summary}) está na etapa "${sp0.stage_label}"`;
        } else if (safeTransitAndEadi.length > 0) {
            const tr0 = safeTransitAndEadi[0];
            autoContext = `o modelo ${tr0.sku} consta com status "${tr0.logistics_status}" e previsão de referência ${tr0.eta_forecast}`;
        }

        const dispClient = opts.client || opts.q || primaryLabel;
        const dispMachine = opts.machine || opts.sku || opts.q || primaryLabel;
        return {
            query: primaryLabel,
            auto_context_summary: autoContext,
            projects: safeProjects,
            transit_and_eadi: safeTransitAndEadi,
            spare_parts: safeParts,
            technical_guides: matchedTemplates,
            suggested_arguments: {
                PRAZO_ATRASO_MAQUINA: generateCommercialArguments({ topic: 'PRAZO_ATRASO_MAQUINA', clientName: dispClient, machineName: dispMachine, mrpContextSummary: autoContext }),
                PECA_REPOSICAO: generateCommercialArguments({ topic: 'PECA_REPOSICAO', clientName: dispClient, machineName: dispMachine, mrpContextSummary: autoContext }),
                DIFICULDADE_USO_TECNICA: generateCommercialArguments({ topic: 'DIFICULDADE_USO_TECNICA', clientName: dispClient, machineName: dispMachine, mrpContextSummary: autoContext })
            },
            next_10_percent_reminder: [
                'Saldo físico da gaveta nacionalizada (Almoxarifado) ➔ Acionar Peças/Estoque (1 clique)',
                '2ª via de Boleto / Crédito / NF emitida ➔ Acionar Financeiro / Fernanda (1 clique)',
                'Rastreio de caminhão na estrada ➔ Acionar Logística / Márcio (1 clique)',
                'Validação de Garantia por Nº de Série ➔ Acionar Assistência / Patrícia & Raiane (1 clique)'
            ]
        };
    }

    // =========================================================================
    // HIDRATAÇÃO DE CARDS, CÁLCULO DE SLA & PLACAR DE DISCIPLINA POR VENDEDOR
    // =========================================================================
    function hydrateTicketRow(row) {
        if (!row) return null;
        let timeline = [];
        try { timeline = JSON.parse(row.timeline_json || '[]'); } catch (e) { timeline = []; }

        const nowMs = Date.now();
        const isResolved = !!row.is_resolved;

        const callbackPending = !isResolved &&
            (row.call_outcome === 'SELLER_BUSY_CALLBACK' || row.call_outcome === 'SELLER_ASKED_TRANSFER' || row.call_outcome === 'SELLER_ABSENT_COVERED') &&
            !row.callback_completed_at;
        const callbackDueMs = row.callback_due_at ? new Date(row.callback_due_at).getTime() : 0;
        const callbackOverdue = callbackPending && callbackDueMs > 0 && nowMs > callbackDueMs;

        const slaDueMs = row.sla_due_at ? new Date(row.sla_due_at).getTime() : 0;
        const slaOverdue = !isResolved && slaDueMs > 0 && nowMs > slaDueMs;

        const copilot = generateCommercialArguments({
            topic: row.request_topic,
            clientName: row.client_name,
            clientContactName: row.client_contact_name || '',
            machineName: row.machine_name,
            machineSku: row.machine_sku,
            sellerName: row.seller_name,
            originalSellerName: row.original_seller_name || '',
            mrpContextSummary: row.linked_mrp_ref || '',
            departmentResponse: row.department_response || ''
        });

        return Object.assign({}, row, {
            is_resolved: isResolved ? 1 : 0,
            callback_pending: callbackPending,
            callback_overdue: callbackOverdue,
            sla_overdue: slaOverdue,
            has_attachment: !!row.attachment_filename,
            timeline,
            copilot_suggestion: copilot
        });
    }

    function buildSellerDisciplineScorecard(tickets) {
        const bySeller = {};
        tickets.forEach((t) => {
            const key = t.seller_name || 'Sem Vendedor';
            if (!bySeller[key]) {
                bySeller[key] = {
                    seller_name: key,
                    seller_email: t.seller_email || '',
                    total_tickets: 0,
                    reception_calls: 0,
                    answered_immediately: 0,
                    busy_callbacks: 0,
                    pushed_transfer_penalty: 0,
                    proactive_alerts: 0,
                    overdue_open: 0,
                    resolved_with_client_informed: 0
                };
            }
            const s = bySeller[key];
            s.total_tickets++;
            if (t.entry_channel === 'RECEPCAO_TELEFONE') {
                s.reception_calls++;
                if (t.call_outcome === 'SELLER_ANSWERED') s.answered_immediately++;
                else if (t.call_outcome === 'SELLER_BUSY_CALLBACK') s.busy_callbacks++;
                else if (t.call_outcome === 'SELLER_ASKED_TRANSFER') s.pushed_transfer_penalty++;
            }
            if (t.entry_channel === 'ALERTA_PROATIVO_MRP') {
                s.proactive_alerts++;
            }
            if (!t.is_resolved && (t.sla_overdue || t.callback_overdue)) {
                s.overdue_open++;
            }
            if (t.is_resolved) {
                s.resolved_with_client_informed++;
            }
        });

        return Object.values(bySeller)
            .map((s) => {
                const welcomeRate = s.reception_calls > 0
                    ? Math.round(((s.reception_calls - s.pushed_transfer_penalty) / s.reception_calls) * 100)
                    : 100;
                return Object.assign(s, { welcome_rate_percent: welcomeRate });
            })
            .sort((a, b) => (b.pushed_transfer_penalty - a.pushed_transfer_penalty) || (b.total_tickets - a.total_tickets));
    }

    // =========================================================================
    // CENÁRIOS REAIS DE DEMONSTRAÇÃO (SEED INICIAL)
    // =========================================================================
    async function seedVoiceDemoScenarios() {
        const now = new Date();
        const nowIso = now.toISOString();
        const minus45m = addMinutesIso(now, -45);
        const minus15m = addMinutesIso(now, -15);
        const plus15m = addMinutesIso(now, 15);
        const plus2h = addHoursIso(now, 2);
        const plus4h = addHoursIso(now, 4);
        const plus2d = addHoursIso(now, 48);

        const demos = [
            {
                ticket_code: 'VOZ-PILOTO-001',
                stage: 1,
                is_resolved: 0,
                entry_channel: 'RECEPCAO_TELEFONE',
                receptionist_name: 'Recepção Tecfag',
                call_outcome: 'SELLER_ASKED_TRANSFER',
                callback_due_at: minus15m, // já estourou para demonstrar o alerta vermelho gerencial!
                callback_completed_at: '',
                client_name: 'NUTRI SABOR ALIMENTOS LTDA',
                client_cnpj: '28.441.902/0001-15',
                client_contact_name: 'Marcos (Gerente Industrial)',
                client_phone: '(19) 99712-4410',
                seller_name: 'Victor Goes',
                seller_email: 'vendas12@tecfag.com.br',
                request_topic: 'PRAZO_ATRASO_MAQUINA',
                target_department: 'PROJETOS',
                urgency: 'URGENTE',
                machine_sku: 'BF650',
                machine_name: 'Seladora Automática Side Sealer BF 650',
                erp_order_or_nf: 'Ped. 0089112',
                linked_mrp_ref: 'Lote em Desembaraço / Porto Seco EADI Bauru — previsão de liberação nacionalizada na próxima semana',
                customer_question: 'Cliente ligou na Recepção querendo saber por que a máquina BF 650 ainda não chegou e qual a data real. Vendedor pediu no ramal para passar direto para Logística/Projetos sem falar com o cliente.',
                seller_triage_notes: '',
                department_owner_name: 'Fernando Mendes',
                department_response: '',
                sla_due_at: plus2h,
                next_followup_at: plus2d,
                timeline: [
                    { at: minus45m, type: 'RECEPTION_TRANSFER_ALERT', actor: 'Recepção Tecfag', role: 'Portaria / Telefone', text: '🚨 Cliente Marcos ligou procurando Victor Goes. No ramal, vendedor pediu para transferir direto a outro setor sem atender o cliente. Sistema manteve o card sob responsabilidade do vendedor e alertou Gerência Comercial.' }
                ]
            },
            {
                ticket_code: 'VOZ-PILOTO-002',
                stage: 2,
                is_resolved: 0,
                entry_channel: 'RECEPCAO_TELEFONE',
                receptionist_name: 'Recepção Tecfag',
                call_outcome: 'SELLER_BUSY_CALLBACK',
                callback_due_at: plus15m,
                callback_completed_at: nowIso,
                client_name: 'LATICÍNIOS VALE VERDE LTDA',
                client_cnpj: '14.889.320/0001-77',
                client_contact_name: 'Juliana (Compras)',
                client_phone: '(35) 99822-1190',
                seller_name: 'Beatriz Ribeiro',
                seller_email: 'vendas7@tecfag.com.br',
                request_topic: 'PECA_REPOSICAO',
                target_department: 'PECAS',
                urgency: 'MAQUINA_PARADA',
                machine_sku: 'FRD1000',
                machine_name: 'Seladora Contínua Automática FRD-1000 Inox',
                machine_serial: 'SN-FRD-2025-412',
                erp_order_or_nf: 'NF 0074120',
                linked_mrp_ref: 'Verificar saldo prateleira Next (Fita Teflon + Correia Dentada) ou vincular SOL-PEC expresso',
                customer_question: 'Máquina parada na linha de embalagem de queijo ralado! Cliente precisa urgente saber se temos kit de fita de teflon + resistência da FRD-1000 para envio hoje por Sedex.',
                seller_triage_notes: 'Retornei a ligação em 8 minutos! Acolhi a Juliana, confirmei largura da cinta e acionei Peças com prioridade Máquina Parada (SLA 2h).',
                department_owner_name: 'Guilherme / Raiane (Peças)',
                department_response: '',
                sla_due_at: plus2h,
                next_followup_at: addHoursIso(now, 24),
                timeline: [
                    { at: minus45m, type: 'RECEPTION_CALLBACK', actor: 'Recepção Tecfag', role: 'Portaria / Telefone', text: '📞 Cliente Juliana ligou procurando Beatriz Ribeiro (estava em outra chamada). Gerado alerta de retorno em 30 min.' },
                    { at: minus15m, type: 'CALLBACK_DONE', actor: 'Beatriz Ribeiro', role: 'Comercial', text: '✅ Retornei ligação ao cliente dentro do SLA (8 min), levantei os dados da FRD-1000 e direcionei para Peças & Reposição.' }
                ]
            },
            {
                ticket_code: 'VOZ-PILOTO-003',
                stage: 2,
                is_resolved: 0,
                entry_channel: 'WHATSAPP_DIRETO',
                receptionist_name: '',
                call_outcome: 'DIRECT',
                callback_due_at: '',
                callback_completed_at: '',
                client_name: 'CAFÉ SERRA NEGRA TORREFAÇÃO LTDA',
                client_cnpj: '41.209.551/0001-04',
                client_contact_name: 'Roberto',
                client_phone: '(11) 99145-7788',
                seller_name: 'Denise Gomes',
                seller_email: 'vendas16@tecfag.com.br',
                request_topic: 'FINANCEIRO_BOLETO_NF',
                target_department: 'FINANCEIRO',
                urgency: 'ROTINA',
                machine_sku: 'PAMQLQAU003',
                machine_name: 'Envasadora Semiautomática DGF 500',
                erp_order_or_nf: 'NF 0079310',
                linked_mrp_ref: 'Consulta dos 10% no ERP NEXT ONE (Módulo Financeiro)',
                customer_question: 'Cliente pediu 2ª via atualizada do 2º boleto no Next e confirmação do XML da NF 0079310.',
                seller_triage_notes: 'Cliente chamou no meu WhatsApp comercial. Acolhi na hora e direcionei para a Fernanda.',
                department_owner_name: 'Fernanda Cristina (Financeiro)',
                department_response: '',
                sla_due_at: plus4h,
                next_followup_at: plus2d,
                tecfagchat_deal_id: '',
                tecfagchat_conversation_id: '',
                timeline: [
                    { at: minus45m, type: 'CREATED', actor: 'Denise Gomes', role: 'Comercial', text: '💬 Solicitação aberta pelo vendedor e direcionada ao Financeiro (Fernanda).' }
                ]
            },
            {
                ticket_code: 'VOZ-PILOTO-004',
                stage: 3,
                is_resolved: 0,
                entry_channel: 'RECEPCAO_TELEFONE',
                receptionist_name: 'Recepção Tecfag',
                call_outcome: 'SELLER_ANSWERED',
                callback_due_at: '',
                callback_completed_at: minus45m,
                client_name: ' EMPÓRIO DAS PIMENTAS INDÚSTRIA LTDA',
                client_cnpj: '33.701.448/0001-92',
                client_contact_name: 'Henrique',
                client_phone: '(16) 99604-3321',
                seller_name: 'Adriano Ordonho',
                seller_email: 'vendas20@tecfag.com.br',
                request_topic: 'DIFICULDADE_USO_TECNICA',
                target_department: 'ASSISTENCIA',
                urgency: 'URGENTE',
                machine_sku: 'DGF500',
                machine_name: 'Envasadora Semiautomática Pastosos DGF 500',
                machine_serial: 'SN-DGF-2026-108',
                erp_order_or_nf: 'NF 0078990',
                linked_mrp_ref: 'Checklist Oficial DGF: exige 6 bar constantes de ar comprimido',
                customer_question: 'Cliente relatou variação de volume no fim do curso do pistão da DGF 500.',
                seller_triage_notes: 'Atendi na hora pela Recepção! Usei o Guia Rápido do MRP, pedi vídeo de 15s e vi que o manômetro dele caía para 3,5 bar. Passei p/ Pós-Venda validar regulagem.',
                department_owner_name: 'Patrícia / Raiane (Pós-Venda)',
                department_response: 'Vídeo analisado pelo Téc. Renato! O compressor do cliente estava regulado em 3,5 bar; orientamos subir regulador filtro-lubrifil para 6 bar constantes e ajustar sensor magnético traseiro. Vídeo passo a passo liberado p/ enviar ao cliente!',
                sla_due_at: plus4h,
                next_followup_at: plus2d,
                timeline: [
                    { at: minus45m, type: 'RECEPTION_ANSWERED', actor: 'Recepção Tecfag', role: 'Portaria / Telefone', text: '🟢 Cliente ligou e Adriano Ordonho atendeu prontamente na primeira chamada!' },
                    { at: minus45m, type: 'TRIAGE', actor: 'Adriano Ordonho', role: 'Comercial', text: '🛠️ Fiz triagem inicial com o Raio-X (6 bar) e encaminhei vídeo de 15s do cliente para Assistência/Pós-Venda.' },
                    { at: minus15m, type: 'DEPT_READY', actor: 'Patrícia (Pós-Venda)', role: 'Assistência / Pós-Venda', text: '✅ Solução técnica pronta! Card devolvido à Coluna 4 para o Adriano dar a boa notícia ao cliente e confirmar fechamento.' }
                ]
            },
            {
                ticket_code: 'VOZ-PILOTO-000',
                stage: 3,
                is_resolved: 1,
                entry_channel: 'ALERTA_PROATIVO_MRP',
                receptionist_name: '',
                call_outcome: 'DIRECT',
                callback_due_at: '',
                callback_completed_at: '',
                client_name: 'PHARMA CAPS SUPLEMENTOS LTDA',
                client_cnpj: '19.554.110/0001-60',
                client_contact_name: 'Dra. Camila',
                client_phone: '(11) 98811-2030',
                seller_name: 'Diana Vieira',
                seller_email: 'vendas14@tecfag.com.br',
                request_topic: 'PECA_REPOSICAO',
                target_department: 'PECAS',
                urgency: 'URGENTE',
                machine_sku: 'FUSION1200',
                machine_name: 'Encapsuladora Automática Fusion 1200',
                erp_order_or_nf: 'SOL-PEC-2026-0053',
                linked_mrp_ref: 'Remessa Aérea Expressa liberada na alfândega — entrega antecipada confirmada',
                customer_question: 'Acompanhamento proativo de peça sob encomenda em trânsito aéreo.',
                seller_triage_notes: 'Recebi alerta de atualização do MRP e avisei a Dra. Camila ANTES dela ligar cobrando.',
                department_owner_name: 'Guilherme Bertola (Peças)',
                department_response: 'Peça conferida na chegada e despachada via Sedex 10 (rastreio confirmado).',
                client_informed_note: 'Dra. Camila agradeceu muito por avisarmos antes dela precisar ligar e já pediu cotação de uma polidora de cápsulas nova!',
                sla_due_at: nowIso,
                next_followup_at: '',
                resolved_at: nowIso,
                timeline: [
                    { at: minus45m, type: 'PROACTIVE', actor: 'Diana Vieira', role: 'Comercial', text: '🔔 Alerta Proativo do MRP: informei a cliente preventivamente sobre o desembaraço da peça.' },
                    { at: nowIso, type: 'RESOLVED', actor: 'Diana Vieira', role: 'Comercial', text: '🏁 Cliente informada e 100% satisfeita — gerou até nova oportunidade comercial de polidora!' }
                ]
            }
        ];

        for (const d of demos) {
            await vRun(
                `INSERT OR IGNORE INTO voice_tickets (
                    ticket_code, stage, is_resolved, entry_channel, receptionist_name, call_outcome,
                    callback_due_at, callback_completed_at, client_name, client_cnpj, client_cnpj_clean,
                    client_contact_name, client_phone, client_whatsapp_e164, seller_name, seller_email,
                    request_topic, target_department, urgency, machine_sku, machine_name, machine_serial,
                    erp_order_or_nf, linked_mrp_ref, customer_question, seller_triage_notes,
                    department_owner_name, department_response, client_informed_note, sla_due_at,
                    next_followup_at, tecfagchat_deal_id, tecfagchat_conversation_id,
                    timeline_json, created_at, updated_at, resolved_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    d.ticket_code, d.stage, d.is_resolved, d.entry_channel, d.receptionist_name, d.call_outcome,
                    d.callback_due_at, d.callback_completed_at, d.client_name.trim(), d.client_cnpj, cleanDigits(d.client_cnpj),
                    d.client_contact_name, d.client_phone, normalizePhoneE164(d.client_phone), d.seller_name, d.seller_email,
                    d.request_topic, d.target_department, d.urgency, d.machine_sku, d.machine_name, d.machine_serial || '',
                    d.erp_order_or_nf, d.linked_mrp_ref, d.customer_question, d.seller_triage_notes,
                    d.department_owner_name, d.department_response, d.client_informed_note || '', d.sla_due_at,
                    d.next_followup_at, d.tecfagchat_deal_id || '', d.tecfagchat_conversation_id || '',
                    JSON.stringify(d.timeline || []), nowIso, nowIso, d.resolved_at || ''
                ]
            );
        }
    }

    async function seedReceptionDeskDefaults() {
        const now = new Date();
        const nowIso = now.toISOString();
        const minus19m = addMinutesIso(now, -19);
        const minus2h = addHoursIso(now, -2);
        const minus95m = addMinutesIso(now, -95);

        const wCnt = await vGet(`SELECT COUNT(*) as cnt FROM reception_walkins`);
        if (!wCnt || wCnt.cnt === 0) {
            await vRun(
                `INSERT INTO reception_walkins (
                    client_name, client_cnpj, visitor_person_name, visit_purpose, contract_or_order, machine_desc,
                    assigned_area, seller_name, status, notes, bottleneck_reason, arrived_at, departed_at, wait_minutes, created_by
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 'Recepção')`,
                [
                    'PANIFICADORA SABOR DO TRIGO LTDA',
                    '19.442.810/0001-33',
                    'Sr. Roberto (Motorista da empresa)',
                    'MAQUINA_NOVA',
                    'Ped. 0089310',
                    'Seladora Contínua FRD-1000',
                    'Expedição (Márcio / Viviane / Alifer)',
                    'Beatriz Ribeiro',
                    'WAITING',
                    'Aguardando confirmação de baixa do boleto de entrada no Financeiro para liberar na doca.',
                    'Aguardando confirmação / liberação no Financeiro',
                    minus19m
                ]
            );
            await vRun(
                `INSERT INTO reception_walkins (
                    client_name, client_cnpj, visitor_person_name, visit_purpose, contract_or_order, machine_desc,
                    assigned_area, seller_name, status, notes, arrived_at, departed_at, wait_minutes, created_by
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 11, 'Recepção')`,
                [
                    'GRÁFICA RÁPIDA BAURU LTDA',
                    '22.118.904/0001-50',
                    'Lucas (Portador)',
                    'RETIRADA_PECA',
                    'Ped. Peça 4412',
                    'Fita de Teflon + Resistência',
                    'Peças (Guilherme / Keicy)',
                    'Guilherme Bertola',
                    'COMPLETED',
                    'Atendido pelo Guilherme no balcão de peças.',
                    minus2h,
                    minus95m
                ]
            );
        }

        const dCnt = await vGet(`SELECT COUNT(*) as cnt FROM reception_deliveries`);
        if (!dCnt || dCnt.cnt === 0) {
            await vRun(
                `INSERT INTO reception_deliveries (
                    category, sender_or_carrier, description, recipient_key, recipient_label, status, received_at, received_by
                ) VALUES (?, ?, ?, ?, ?, 'PENDING_PICKUP', ?, 'Recepção')`,
                ['FEDEX_COMEX', 'FedEx Express', 'Envelope Original B/L + Documentos Importação', 'JHENIFER_COMEX', 'Jhenifer (Importação / Comex)', minus19m]
            );
            await vRun(
                `INSERT INTO reception_deliveries (
                    category, sender_or_carrier, description, recipient_key, recipient_label, status, received_at, received_by
                ) VALUES (?, ?, ?, ?, ?, 'PENDING_PICKUP', ?, 'Recepção')`,
                ['MERCADO_LIVRE', 'Mercado Livre', '2 caixas pequenas (insumos oficina — recebido p/ apoiar Doca em dia de container)', 'DOCA_EXPEDICAO', 'Expedição / Doca (Márcio, Viviane, Alifer)', minus95m]
            );
            await vRun(
                `INSERT INTO reception_deliveries (
                    category, sender_or_carrier, description, recipient_key, recipient_label, status, picked_up_by, received_at, delivered_at, received_by
                ) VALUES (?, ?, ?, ?, ?, 'DELIVERED', 'Fernanda Cristina', ?, ?, 'Recepção')`,
                ['CONTA_CONSUMO', 'CPFL Paulista', 'Fatura mensal de energia elétrica', 'FINANCEIRO', 'Financeiro (Fernanda Cristina)', minus2h, minus95m]
            );
        }

        const cCnt = await vGet(`SELECT COUNT(*) as cnt FROM reception_contacts`);
        if (!cCnt || cCnt.cnt === 0) {
            const starterContacts = [
                ['MANUTENCAO_PREDIAL', 'Sr. Cidinho (Manutenção Geral & Apoio Predial)', '(14) 99700-0000', 'Apoio geral predial, reparos e emergências da estrutura'],
                ['UTILIDADES_AGUA_LUZ', 'Fornecedor de Água Mineral (Galões Recepção/Copa)', '(14) 3200-0000', 'Pedido rápido de reposição de galões de água'],
                ['IMPRESSORAS_TI', 'Assistência Técnica de Impressoras (Locação/Toner)', '(14) 3200-0001', 'Manutenção de impressoras, atolamento e troca de toner'],
                ['EMERGENCIA', 'CPFL Energia — Falta de Força / Emergência (0800)', '0800 010 1010', 'Informar código da unidade consumidora em caso de queda de energia'],
                ['IMPRESSORAS_TI', 'Operadora de Internet & Telefonia Fixa (PABX)', '0800 777 0000', 'Suporte prioritário em caso de queda de link ou ramais']
            ];
            for (const [cat, name, phone, notes] of starterContacts) {
                await vRun(
                    `INSERT INTO reception_contacts (category, name, phone, notes, updated_at) VALUES (?, ?, ?, ?, ?)`,
                    [cat, name, phone, notes, nowIso]
                );
            }
        }
    }

    async function seedReceptionCallLogsDefaults() {
        const cntRow = await vGet(`SELECT COUNT(*) as cnt FROM reception_call_logs`);
        if (cntRow && cntRow.cnt > 0) return;

        const now = new Date();
        const sampleCalls = [
            {
                minsAgo: 18,
                client_name: 'NUTRI SABOR ALIMENTOS LTDA',
                client_cnpj: '28.441.902/0001-15',
                caller_info: 'Marcos • (19) 99712-4410',
                seller_name: 'Victor Goes',
                topic_code: 'PRAZO_ATRASO_MAQUINA',
                outcome_code: 'PASSED_TO_SECTOR',
                passed_sector_code: 'PROJETOS'
            },
            {
                minsAgo: 42,
                client_name: 'LATICÍNIOS VALE VERDE LTDA',
                client_cnpj: '14.889.320/0001-77',
                caller_info: 'Juliana • (35) 99822-1190',
                seller_name: 'Beatriz Ribeiro',
                topic_code: 'PECA_REPOSICAO',
                outcome_code: 'ANSWERED',
                passed_sector_code: ''
            },
            {
                minsAgo: 55,
                client_name: 'METALÚRGICA VALE DO AÇO LTDA',
                client_cnpj: '24.771.090/0001-11',
                caller_info: 'Eng. Carlos • (19) 99210-3344',
                seller_name: 'Victor Goes',
                topic_code: 'PECA_REPOSICAO',
                outcome_code: 'ASKED_TAKE_MESSAGE',
                passed_sector_code: ''
            },
            {
                minsAgo: 75,
                client_name: 'STALO BAURU MOBILIARIO ESCOLAR LTDA',
                client_cnpj: '51.482.110/0001-90',
                caller_info: 'Compras • (14) 3203-8800',
                seller_name: 'Guilherme Bertola',
                topic_code: 'PECA_REPOSICAO',
                outcome_code: 'ANSWERED',
                passed_sector_code: ''
            },
            {
                minsAgo: 92,
                client_name: 'COOPERATIVA AGRO INDUSTRIAL SUL',
                client_cnpj: '11.409.882/0001-55',
                caller_info: 'Fernanda (Compras)',
                seller_name: 'Beatriz Ribeiro',
                topic_code: 'CONTRATO_PEDIDO',
                outcome_code: 'IN_ANOTHER_CALL',
                passed_sector_code: ''
            },
            {
                minsAgo: 110,
                client_name: 'CAFÉ SERRA NEGRA TORREFAÇÃO LTDA',
                client_cnpj: '09.331.410/0001-42',
                caller_info: 'Roberto • (11) 99145-7788',
                seller_name: 'Victor Goes',
                topic_code: 'PECA_REPOSICAO',
                outcome_code: 'PASSED_TO_SECTOR',
                passed_sector_code: 'PECAS'
            },
            {
                minsAgo: 145,
                client_name: 'EMPÓRIO DAS PIMENTAS INDÚSTRIA LTDA',
                client_cnpj: '33.192.550/0001-08',
                caller_info: 'Henrique • (16) 99604-3321',
                seller_name: 'Adriano Ordonho',
                topic_code: 'DIFICULDADE_USO_TECNICA',
                outcome_code: 'ANSWERED',
                passed_sector_code: ''
            },
            {
                minsAgo: 190,
                client_name: 'D FAZENDA ALIMENTOS LTDA',
                client_cnpj: '36.550.453/0001-39',
                caller_info: 'Financeiro • (31) 98841-1200',
                seller_name: 'Melissa Gomes',
                topic_code: 'FINANCEIRO_BOLETO_NF',
                outcome_code: 'PASSED_TO_SECTOR',
                passed_sector_code: 'FINANCEIRO'
            },
            {
                minsAgo: 230,
                client_name: 'BIOFÁRMACO SUPLEMENTOS NUTRICIONAIS SA',
                client_cnpj: '41.908.220/0001-64',
                caller_info: 'Dra. Camila • (11) 98112-5090',
                seller_name: 'Diana Vieira',
                topic_code: 'RASTREIO_TRANSPORTE',
                outcome_code: 'RANG_NO_ANSWER',
                passed_sector_code: ''
            },
            {
                minsAgo: 270,
                client_name: 'FRIGORÍFICO ESTRELA DO SUL LTDA',
                client_cnpj: '17.602.411/0001-28',
                caller_info: 'Paulo (Manutenção)',
                seller_name: 'Denise Gomes',
                topic_code: 'PECA_REPOSICAO',
                outcome_code: 'ABSENT_VACATION',
                passed_sector_code: ''
            }
        ];

        for (const c of sampleCalls) {
            await vRun(
                `INSERT INTO reception_call_logs (
                    client_name, client_cnpj, caller_info, seller_name, topic_code, outcome_code, passed_sector_code, created_at, created_by
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Recepção')`,
                [
                    c.client_name,
                    c.client_cnpj,
                    c.caller_info,
                    c.seller_name,
                    c.topic_code,
                    c.outcome_code,
                    c.passed_sector_code,
                    addMinutesIso(now, -c.minsAgo)
                ]
            );
        }
        await vRun(
            `UPDATE reception_walkins SET bottleneck_reason = 'Aguardando confirmação / liberação no Financeiro' WHERE status <> 'COMPLETED' AND TRIM(COALESCE(bottleneck_reason, '')) = ''`
        );
    }

    function buildCommercialDiagnostic(callLogs, walkins) {
        const rawCalls = Array.isArray(callLogs) ? callLogs : [];
        const calls = rawCalls.map((c) => Object.assign({}, c, {
            target_type: c.target_type === 'SECTOR' ? 'SECTOR' : 'SELLER',
            outcome_code: normalizeCallOutcomeCode(c.outcome_code),
            is_followup_complaint: Number(c.is_followup_complaint) ? 1 : 0
        }));
        const wks = Array.isArray(walkins) ? walkins : [];
        const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : 0);

        const totalCompanyCalls = calls.length;
        const sellerCalls = calls.filter((c) => c.target_type !== 'SECTOR');
        const directSectorCalls = calls.filter((c) => c.target_type === 'SECTOR');

        // Satisfação Geral da Empresa (1º Contato Atendido na Hora: Vendedores + Setores + Coberturas de Férias/Externo!)
        const isCoveredOnFirstCall = (c) => {
            if (c.outcome_code === 'ANSWERED') return true;
            if (c.outcome_code === 'ABSENT_VACATION') {
                const cov = String(c.covered_by_target || '');
                return cov.startsWith('SELLER:') || cov.startsWith('SECTOR:');
            }
            return false;
        };
        const overallFirstContactAnswered = calls.filter(isCoveredOnFirstCall).length;
        const followupComplaintCount = calls.filter((c) => c.is_followup_complaint === 1).length;

        // Métricas exclusivas das ligações destinadas aos Vendedores (100% justo!)
        const totalSellerCalls = sellerCalls.length;
        const answeredCount = sellerCalls.filter((c) => c.outcome_code === 'ANSWERED').length;
        const inAnotherCallCount = sellerCalls.filter((c) => c.outcome_code === 'IN_ANOTHER_CALL').length;
        const absentCount = sellerCalls.filter((c) => c.outcome_code === 'ABSENT_VACATION').length;
        const absentCoveredCount = sellerCalls.filter((c) => c.outcome_code === 'ABSENT_VACATION' && isCoveredOnFirstCall(c)).length;
        const absentUncoveredCount = Math.max(0, absentCount - absentCoveredCount);
        const justifiedTotalCount = inAnotherCallCount + absentCount;

        const noAnswerCount = sellerCalls.filter((c) => c.outcome_code === 'RANG_NO_ANSWER').length;
        const passedCount = sellerCalls.filter((c) => c.outcome_code === 'PASSED_TO_SECTOR').length;
        const askedMessageCount = sellerCalls.filter((c) => c.outcome_code === 'ASKED_TAKE_MESSAGE').length;
        const refusedTotalCount = passedCount + askedMessageCount;
        const unansweredOrRefusedCount = noAnswerCount + refusedTotalCount;

        // Métricas das ligações em que o cliente pediu DIRETO o Setor (Financeiro, Assistência, Peças, etc.)
        const directSectorAnsweredCount = directSectorCalls.filter((c) => c.outcome_code === 'ANSWERED').length;
        const directSectorNoAnswerCount = directSectorCalls.filter((c) => c.outcome_code === 'RANG_NO_ANSWER').length;

        // Mapa de quantos clientes da carteira ERP de cada vendedor ligaram direto p/ setores (informativo, sem penalizar!)
        const portfolioBypassBySeller = {};
        directSectorCalls.forEach((c) => {
            const accSeller = String(c.account_seller_name || '').trim();
            if (accSeller) {
                portfolioBypassBySeller[accSeller] = (portfolioBypassBySeller[accSeller] || 0) + 1;
            }
        });

        // 1) Placar por Vendedor (avalia SOMENTE quando o cliente procurou o vendedor!)
        const sellerMap = {};
        sellerCalls.forEach((c) => {
            const sName = c.seller_name || 'Sem Vendedor';
            if (!sellerMap[sName]) {
                sellerMap[sName] = {
                    seller_name: sName,
                    total_calls: 0,
                    answered: 0,
                    in_another_call: 0,
                    absent_vacation: 0,
                    justified_total: 0,
                    rang_no_answer: 0,
                    passed_to_sector: 0,
                    asked_take_message: 0,
                    refused_total: 0,
                    unanswered_or_refused: 0,
                    followup_complaints: 0
                };
            }
            const rec = sellerMap[sName];
            rec.total_calls++;
            if (c.is_followup_complaint) rec.followup_complaints++;
            if (c.outcome_code === 'ANSWERED') rec.answered++;
            else if (c.outcome_code === 'IN_ANOTHER_CALL') { rec.in_another_call++; rec.justified_total++; }
            else if (c.outcome_code === 'ABSENT_VACATION') { rec.absent_vacation++; rec.justified_total++; }
            else if (c.outcome_code === 'RANG_NO_ANSWER') { rec.rang_no_answer++; rec.unanswered_or_refused++; }
            else if (c.outcome_code === 'PASSED_TO_SECTOR') { rec.passed_to_sector++; rec.refused_total++; rec.unanswered_or_refused++; }
            else if (c.outcome_code === 'ASKED_TAKE_MESSAGE') { rec.asked_take_message++; rec.refused_total++; rec.unanswered_or_refused++; }
        });
        const bySeller = Object.values(sellerMap)
            .map((s) => Object.assign({}, s, {
                portfolio_direct_sector_calls: portfolioBypassBySeller[s.seller_name] || 0,
                direct_answer_rate_pct: pct(s.answered, s.total_calls),
                no_answer_rate_pct: pct(s.rang_no_answer, s.total_calls),
                refused_rate_pct: pct(s.refused_total, s.total_calls),
                passed_sector_rate_pct: pct(s.passed_to_sector, s.total_calls),
                unanswered_or_refused_rate_pct: pct(s.unanswered_or_refused, s.total_calls)
            }))
            .sort((a, b) =>
                (b.refused_total - a.refused_total) ||
                (b.rang_no_answer - a.rang_no_answer) ||
                (b.total_calls - a.total_calls)
            );

        // 1.B) Placar de Atendimento Direto dos Setores Internos (Peças, Assistência, Financeiro, Expedição...)
        const directSecMap = {};
        directSectorCalls.forEach((c) => {
            const sc = c.target_sector_code || 'PECAS';
            if (!directSecMap[sc]) {
                directSecMap[sc] = {
                    sector_code: sc,
                    total_calls: 0,
                    answered: 0,
                    in_another_call: 0,
                    rang_no_answer: 0,
                    asked_take_message: 0,
                    followup_complaints: 0
                };
            }
            const sr = directSecMap[sc];
            sr.total_calls++;
            if (c.is_followup_complaint) sr.followup_complaints++;
            if (c.outcome_code === 'ANSWERED') sr.answered++;
            else if (c.outcome_code === 'IN_ANOTHER_CALL') sr.in_another_call++;
            else if (c.outcome_code === 'RANG_NO_ANSWER') sr.rang_no_answer++;
            else sr.asked_take_message++;
        });
        const byDirectSector = Object.values(directSecMap)
            .map((sr) => {
                const dObj = DEPARTMENTS.find((d) => d.code === sr.sector_code);
                return Object.assign({}, sr, {
                    sector_label: dObj ? dObj.label : sr.sector_code,
                    leader: dObj ? dObj.leader : '',
                    direct_answer_rate_pct: pct(sr.answered, sr.total_calls)
                });
            })
            .sort((a, b) => b.total_calls - a.total_calls);

        // 1.C) Mapa "Para Onde Vão as Ligações da Empresa?" (Destino Final Real de 100% das chamadas!)
        const destMap = {};
        const addDest = (key, label, isDirect) => {
            if (!destMap[key]) destMap[key] = { key, label, direct_count: 0, redirected_count: 0, total_count: 0 };
            if (isDirect) destMap[key].direct_count++;
            else destMap[key].redirected_count++;
            destMap[key].total_count++;
        };
        calls.forEach((c) => {
            if (c.target_type === 'SECTOR') {
                const dObj = DEPARTMENTS.find((d) => d.code === c.target_sector_code);
                addDest('SECTOR_' + c.target_sector_code, dObj ? dObj.label : c.target_sector_code, true);
            } else if (c.outcome_code === 'PASSED_TO_SECTOR' && c.passed_sector_code) {
                const dObj = DEPARTMENTS.find((d) => d.code === c.passed_sector_code);
                addDest('SECTOR_' + c.passed_sector_code, dObj ? dObj.label : c.passed_sector_code, false);
            } else if (c.outcome_code === 'ABSENT_VACATION' && String(c.covered_by_target || '').startsWith('SECTOR:')) {
                const secCode = String(c.covered_by_target).slice('SECTOR:'.length);
                const dObj = DEPARTMENTS.find((d) => d.code === secCode);
                addDest('SECTOR_' + secCode, dObj ? dObj.label : secCode, false);
            } else {
                addDest('COMERCIAL_VENDEDORES', '💼 Comercial / Vendedores', true);
            }
        });
        const byDestination = Object.values(destMap)
            .map((d) => Object.assign({}, d, { pct: pct(d.total_count, totalCompanyCalls) }))
            .sort((a, b) => b.total_count - a.total_count);

        // 1.D) Extrato Nominal Auditável (Falhas de atendimento + Externo s/ cobertura + Clientes Cobrando Retorno/Prazo)
        const auditEvents = calls
            .filter((c) =>
                ['RANG_NO_ANSWER', 'PASSED_TO_SECTOR', 'ASKED_TAKE_MESSAGE'].includes(c.outcome_code) ||
                (c.outcome_code === 'ABSENT_VACATION' && String(c.covered_by_target || '') === 'MESSAGE_ONLY') ||
                c.is_followup_complaint === 1
            )
            .map((c) => {
                const tObj = REQUEST_TOPICS.find((t) => t.code === c.topic_code);
                const dObj = c.passed_sector_code ? DEPARTMENTS.find((d) => d.code === c.passed_sector_code) : null;
                const targetDeptObj = c.target_type === 'SECTOR' ? DEPARTMENTS.find((d) => d.code === c.target_sector_code) : null;
                const targetDisplay = c.target_type === 'SECTOR'
                    ? `Setor: ${targetDeptObj ? targetDeptObj.label : c.target_sector_code}`
                    : c.seller_name;

                let mgmtCategory = 'ATENDEU';
                let mgmtLabel = 'Cobrando Retorno / Prazo';
                let outcomeDetail = 'Atendido, porém cliente ligou cobrando retorno/atraso anterior';

                if (c.target_type === 'SECTOR') {
                    if (c.outcome_code === 'RANG_NO_ANSWER') {
                        mgmtCategory = 'SETOR_NAO_ATENDEU';
                        mgmtLabel = 'Setor Não Atendeu';
                        outcomeDetail = 'Cliente pediu direto o setor, mas o ramal chamou sem atender';
                    } else if (c.outcome_code === 'ASKED_TAKE_MESSAGE' || c.outcome_code === 'PASSED_TO_SECTOR') {
                        mgmtCategory = 'SETOR_RECADO';
                        mgmtLabel = 'Recado p/ Setor';
                        outcomeDetail = 'Setor não pôde pegar na hora — anotado recado para retorno';
                    }
                } else {
                    if (c.outcome_code === 'PASSED_TO_SECTOR') {
                        mgmtCategory = 'RECUSOU';
                        mgmtLabel = 'Recusou Atender';
                        outcomeDetail = `Atendeu o ramal e pediu p/ passar a ${dObj ? dObj.label : (c.passed_sector_code || 'outro setor')}`;
                    } else if (c.outcome_code === 'ASKED_TAKE_MESSAGE') {
                        mgmtCategory = 'RECUSOU';
                        mgmtLabel = 'Recusou Atender';
                        outcomeDetail = 'Atendeu o ramal e pediu p/ anotar recado s/ falar c/ cliente';
                    } else if (c.outcome_code === 'RANG_NO_ANSWER') {
                        mgmtCategory = 'NAO_ATENDEU';
                        mgmtLabel = 'Não Atendeu o Ramal';
                        outcomeDetail = 'Ramal do vendedor chamou na mesa e ninguém atendeu';
                    } else if (c.outcome_code === 'ABSENT_VACATION' && String(c.covered_by_target || '') === 'MESSAGE_ONLY') {
                        mgmtCategory = 'EXTERNO_SEM_COBERTURA';
                        mgmtLabel = 'Externo s/ Cobertura';
                        outcomeDetail = 'Vendedor externo/férias — ficou recado (sem cobertura na hora)';
                    }
                }

                return {
                    id: c.id,
                    created_at: c.created_at,
                    target_type: c.target_type,
                    target_sector_code: c.target_sector_code || '',
                    seller_name: targetDisplay,
                    account_seller_name: c.account_seller_name || '',
                    is_followup_complaint: c.is_followup_complaint,
                    client_name: c.client_name,
                    client_cnpj: c.client_cnpj || '',
                    caller_info: c.caller_info || '',
                    topic_code: c.topic_code,
                    topic_label: tObj ? tObj.label : c.topic_code,
                    outcome_code: c.outcome_code,
                    mgmt_category: mgmtCategory,
                    mgmt_label: mgmtLabel,
                    outcome_detail: outcomeDetail,
                    passed_sector_code: c.passed_sector_code || ''
                };
            });

        // 2) Por Assunto da Ligação
        const topicMap = {};
        calls.forEach((c) => {
            const code = c.topic_code || 'PECA_REPOSICAO';
            topicMap[code] = (topicMap[code] || 0) + 1;
        });
        const byTopic = Object.entries(topicMap)
            .map(([code, count]) => {
                const tObj = REQUEST_TOPICS.find((t) => t.code === code);
                return {
                    topic_code: code,
                    topic_label: tObj ? tObj.label : code,
                    count,
                    pct: pct(count, totalCompanyCalls)
                };
            })
            .sort((a, b) => b.count - a.count);

        // 3) Setores que receberam transferências vindas dos vendedores
        const sectorMap = {};
        sellerCalls.filter((c) => c.outcome_code === 'PASSED_TO_SECTOR').forEach((c) => {
            const sCode = c.passed_sector_code || 'OUTRO';
            sectorMap[sCode] = (sectorMap[sCode] || 0) + 1;
        });
        const byPassedSector = Object.entries(sectorMap)
            .map(([code, count]) => {
                const dObj = DEPARTMENTS.find((d) => d.code === code);
                return {
                    sector_code: code,
                    sector_label: dObj ? dObj.label : code,
                    leader: dObj ? dObj.leader : '',
                    count,
                    pct: pct(count, passedCount)
                };
            })
            .sort((a, b) => b.count - a.count);

        // 4) Espera Presencial no Balcão & Gargalos (ignora registros abertos esquecidos de dias anteriores > 8h na média)
        const validWaitRows = wks.filter((w) => {
            const m = Number(w.live_wait_minutes != null ? w.live_wait_minutes : w.wait_minutes) || 0;
            return w.status === 'COMPLETED' || m <= 480;
        });
        const waitValues = validWaitRows.map((w) => Number(w.live_wait_minutes != null ? w.live_wait_minutes : w.wait_minutes) || 0);
        const avgWalkinWaitMin = waitValues.length > 0
            ? Math.round(waitValues.reduce((acc, v) => acc + v, 0) / waitValues.length)
            : 0;
        const longWaitWalkinsCount = wks.filter((w) => {
            const m = Number(w.live_wait_minutes != null ? w.live_wait_minutes : w.wait_minutes) || 0;
            return m >= 15;
        }).length;

        const purpMap = {};
        wks.forEach((w) => {
            const pCode = w.visit_purpose || 'RETIRADA_PECA';
            if (!purpMap[pCode]) purpMap[pCode] = { count: 0, totalMins: 0, longCount: 0 };
            const m = Number(w.live_wait_minutes != null ? w.live_wait_minutes : w.wait_minutes) || 0;
            purpMap[pCode].count++;
            purpMap[pCode].totalMins += m;
            if (m >= 15) purpMap[pCode].longCount++;
        });
        const walkinByPurpose = Object.entries(purpMap)
            .map(([code, agg]) => {
                const pObj = WALKIN_PURPOSES.find((p) => p.code === code);
                return {
                    purpose_code: code,
                    purpose_label: pObj ? pObj.label : code,
                    count: agg.count,
                    avg_wait_min: agg.count > 0 ? Math.round(agg.totalMins / agg.count) : 0,
                    long_wait_count: agg.longCount
                };
            })
            .sort((a, b) => b.count - a.count);

        const walkinBottlenecks = wks
            .filter((w) => {
                const m = Number(w.live_wait_minutes != null ? w.live_wait_minutes : w.wait_minutes) || 0;
                return Boolean(String(w.bottleneck_reason || '').trim()) || m >= 15;
            })
            .slice(0, 15)
            .map((w) => {
                const pObj = WALKIN_PURPOSES.find((p) => p.code === w.visit_purpose);
                return {
                    id: w.id,
                    client_name: w.client_name,
                    visitor_person_name: w.visitor_person_name || '',
                    purpose_label: pObj ? pObj.label : w.visit_purpose,
                    wait_minutes: Number(w.live_wait_minutes != null ? w.live_wait_minutes : w.wait_minutes) || 0,
                    status: w.status,
                    bottleneck_reason: w.bottleneck_reason || w.notes || 'Espera acima de 15 min',
                    seller_name: w.seller_name || '',
                    arrived_at: w.arrived_at
                };
            });

        const within15WalkinsCount = validWaitRows.filter((w) => {
            const m = Number(w.live_wait_minutes != null ? w.live_wait_minutes : w.wait_minutes) || 0;
            return m <= 15;
        }).length;

        return {
            kpis: {
                total_calls: totalCompanyCalls,
                seller_calls_count: totalSellerCalls,
                direct_sector_calls_count: directSectorCalls.length,
                overall_first_contact_answered: overallFirstContactAnswered,
                overall_first_contact_rate_pct: pct(overallFirstContactAnswered, totalCompanyCalls),
                followup_complaint_count: followupComplaintCount,
                followup_complaint_rate_pct: pct(followupComplaintCount, totalCompanyCalls),
                answered_count: answeredCount,
                answered_rate_pct: pct(answeredCount, totalSellerCalls),
                direct_sector_answered_count: directSectorAnsweredCount,
                direct_sector_answered_rate_pct: pct(directSectorAnsweredCount, directSectorCalls.length),
                direct_sector_no_answer_count: directSectorNoAnswerCount,
                in_another_call_count: inAnotherCallCount,
                absent_count: absentCount,
                absent_covered_count: absentCoveredCount,
                absent_uncovered_count: absentUncoveredCount,
                justified_total_count: justifiedTotalCount,
                no_answer_count: noAnswerCount,
                no_answer_rate_pct: pct(noAnswerCount, totalSellerCalls),
                refused_pass_sector_count: passedCount,
                refused_take_message_count: askedMessageCount,
                refused_total_count: refusedTotalCount,
                refused_rate_pct: pct(refusedTotalCount, totalSellerCalls),
                unanswered_or_refused_count: unansweredOrRefusedCount,
                unanswered_or_refused_rate_pct: pct(unansweredOrRefusedCount, totalSellerCalls),
                passed_sector_count: passedCount,
                passed_sector_rate_pct: pct(passedCount, totalSellerCalls),
                total_walkins: wks.length,
                avg_walkin_wait_min: avgWalkinWaitMin,
                long_wait_walkins_count: longWaitWalkinsCount,
                walkin_within_15m_rate_pct: pct(within15WalkinsCount, validWaitRows.length)
            },
            byDestination,
            byDirectSector,
            bySeller,
            auditEvents,
            byTopic,
            byPassedSector,
            walkinByPurpose,
            walkinBottlenecks
        };
    }

    async function generateNextVoiceCode() {
        const row = await vGet(`SELECT MAX(id) as maxId FROM voice_tickets`);
        const nextNum = ((row && row.maxId) ? Number(row.maxId) : 0) + 1;
        return `VOZ-PILOTO-${String(nextNum).padStart(3, '0')}`;
    }

    // =========================================================================
    // ROTAS HTTP ISOLADAS (/sou-sua-voz & /api/customer-voice-test/*)
    // =========================================================================
    app.get(['/sou-sua-voz', '/eu-sou-sua-voz'], (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.sendFile(path.join(__dirname, 'voz-cliente.html'));
    });

    app.get(['/sou-sua-voz/guia.pdf', '/eu-sou-sua-voz/guia.pdf'], (req, res) => {
        const pdfPath = path.join(__dirname, 'Guia_de_Uso_Eu_Sou_Sua_Voz_Aqui_Tecfag.pdf');
        if (!fs.existsSync(pdfPath)) {
            return res.status(404).send('PDF do guia não encontrado.');
        }
        const disposition = String(req.query.download || '') === '1' ? 'attachment' : 'inline';
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `${disposition}; filename="Guia_Rapido_Central_da_Recepcao_Tecfag.pdf"`);
        res.sendFile(pdfPath);
    });

    const ALLOWED_GUIDE_AUDIOS = new Set([
        'guia_vendedor.mp3',
        'guia_recepcao.mp3',
        'guia_setor.mp3',
        'guia_gestao.mp3'
    ]);

    app.get(['/sou-sua-voz/audio/:file', '/eu-sou-sua-voz/audio/:file'], (req, res) => {
        const fname = path.basename(String(req.params.file || ''));
        if (!ALLOWED_GUIDE_AUDIOS.has(fname)) {
            return res.status(404).send('Áudio não encontrado.');
        }
        const audioPath = path.join(__dirname, 'audio', fname);
        if (!fs.existsSync(audioPath)) {
            return res.status(404).send('Áudio não encontrado.');
        }
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(audioPath);
    });

    app.get('/api/customer-voice-test/badge-summary', authenticateToken, async (req, res) => {
        try {
            const allowed = canAccessVoicePilot(req.user);
            if (!allowed) {
                return res.json({ allowed: false, active_count: 0, urgent_alert_count: 0 });
            }
            const rows = await vAll(`SELECT * FROM voice_tickets WHERE is_resolved = 0`);
            const hydrated = rows.map(hydrateTicketRow);
            const urgentAlerts = hydrated.filter((t) =>
                t.call_outcome === 'SELLER_ASKED_TRANSFER' || t.callback_pending || t.sla_overdue || t.urgency === 'MAQUINA_PARADA'
            ).length;
            res.json({
                allowed: true,
                isSuperAdmin: isSuperAdminUser(req.user),
                active_count: hydrated.length,
                urgent_alert_count: urgentAlerts
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/customer-voice-test/bootstrap', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const rows = await vAll(`SELECT * FROM voice_tickets ORDER BY is_resolved ASC, id DESC`);
            const tickets = rows.map(hydrateTicketRow);
            const active = tickets.filter((t) => !t.is_resolved);
            const resolved = tickets.filter((t) => !!t.is_resolved);

            const summary = {
                total_active: active.length,
                pending_callbacks: active.filter((t) => t.callback_pending).length,
                transfer_penalties: tickets.filter((t) => t.call_outcome === 'SELLER_ASKED_TRANSFER').length,
                machine_down: active.filter((t) => t.urgency === 'MAQUINA_PARADA').length,
                awaiting_seller_close: active.filter((t) => t.stage === 3).length,
                resolved_count: resolved.length
            };

            const isSuper = isSuperAdminUser(req.user);
            const canVac = canManageVacations(req.user);
            const vacationRules = await getActiveVacationRules();
            const personaInfo = detectUserGuidePersona(req.user);
            const counters = await getEfficiencyCounters();
            const efficiencyStats = computeEfficiencyStats(tickets, counters);
            const feedbackRows = isSuper
                ? await vAll(`SELECT * FROM voice_guide_feedback ORDER BY id DESC LIMIT 25`)
                : await vAll(`SELECT * FROM voice_guide_feedback WHERE LOWER(author_username) = ? ORDER BY id DESC LIMIT 10`, [String(req.user.username || '').toLowerCase()]);

            const isReceptionUser = personaInfo.persona === 'RECEPCAO';
            // Fase 1: Central da Recepção é a tela padrão limpa para todos os acessos autorizados;
            // a 5ª aba (Diagnóstico Comercial) é exclusiva da Diretoria (Gilson) e Gerência Comercial (Vinícius).
            const canSeeReceptionDesk = true;
            const canViewDiagnostic = canVac && !isReceptionUser;
            const defaultWorkspaceMode = 'RECEPTION';

            const callLogs = await vAll(`SELECT * FROM reception_call_logs ORDER BY id DESC LIMIT 300`);
            const todayPrefix = new Date().toISOString().slice(0, 10);
            const callsTodayCount = callLogs.filter((c) => String(c.created_at || '').startsWith(todayPrefix)).length;

            const walkinsRaw = await vAll(`SELECT * FROM reception_walkins ORDER BY CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END ASC, id DESC LIMIT 80`);
            const nowMs = Date.now();
            const walkins = walkinsRaw.map((w) => {
                const liveWait = w.status === 'COMPLETED'
                    ? (Number(w.wait_minutes) || 0)
                    : Math.max(0, Math.round((nowMs - new Date(w.arrived_at).getTime()) / 60000));
                return Object.assign({}, w, { live_wait_minutes: liveWait });
            });

            const allDeliveries = await vAll(`SELECT * FROM reception_deliveries ORDER BY CASE WHEN status = 'DELIVERED' THEN 1 ELSE 0 END ASC, id DESC LIMIT 100`);
            const deliveries = allDeliveries;

            // Aviso discreto p/ destinatários internos (ex.: Jhenifer vê que há FedEx p/ ela retirar na recepção)
            const unameLow = String(req.user.username || '').toLowerCase().trim();
            const myRecipientKeys = RECEPTION_RECIPIENTS
                .filter((rr) => rr.matchUsers.some((mu) => unameLow === mu || unameLow.startsWith(mu + '@')))
                .map((rr) => rr.key);
            const myPendingDeliveries = allDeliveries.filter((d) =>
                d.status === 'PENDING_PICKUP' && myRecipientKeys.includes(d.recipient_key)
            );

            const contacts = await vAll(`SELECT * FROM reception_contacts ORDER BY category ASC, name ASC`);
            const diagnostic = canViewDiagnostic ? buildCommercialDiagnostic(callLogs, walkins) : null;

            res.json({
                user: {
                    username: req.user.username,
                    role: req.user.role,
                    isSuperAdmin: isSuper,
                    canManageVacations: canVac,
                    canSeeReceptionDesk,
                    canViewDiagnostic,
                    canPreviewPhase2: isSuper,
                    defaultWorkspaceMode,
                    detectedPersona: isReceptionUser ? 'RECEPCAO' : (canViewDiagnostic ? 'GESTAO' : 'RECEPCAO'),
                    greetingName: personaInfo.greetingName,
                    roleBadge: personaInfo.roleBadge
                },
                stages: STAGES,
                departments: DEPARTMENTS,
                urgencies: URGENCY_LEVELS,
                topics: REQUEST_TOPICS,
                callOutcomes: CALL_OUTCOMES,
                receptionCallOutcomes: RECEPTION_CALL_OUTCOMES,
                walkinBottleneckReasons: WALKIN_BOTTLENECK_REASONS,
                sellers: OFFICIAL_SELLERS,
                walkinPurposes: WALKIN_PURPOSES,
                deliveryCategories: DELIVERY_CATEGORIES,
                receptionRecipients: RECEPTION_RECIPIENTS,
                vacationRules,
                guestUsers: [...pilotGuestUsers],
                summary,
                receptionSummary: {
                    calls_today: callsTodayCount,
                    total_calls: callLogs.length,
                    waiting_walkins: walkins.filter((w) => w.status !== 'COMPLETED').length,
                    pending_deliveries: allDeliveries.filter((d) => d.status === 'PENDING_PICKUP').length
                },
                callLogs,
                walkins,
                deliveries,
                myPendingDeliveries,
                contacts,
                diagnostic,
                efficiencyStats,
                guideFeedback: feedbackRows,
                disciplineScorecard: buildSellerDisciplineScorecard(tickets),
                tickets
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Motor Raio-X em 3 Segundos (Projetos + Importações/EADI + Peças SOL-PEC + 65 Checklists + Argumentos)
    app.get('/api/customer-voice-test/raio-x', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            if (String(req.query.track || '') === '1') {
                await incrementEfficiencyCounter('raiox_runs');
            }
            const data = await runCustomerRaioX({
                q: req.query.q || '',
                client: req.query.client || '',
                sku: req.query.sku || '',
                machine: req.query.machine || '',
                ref: req.query.ref || ''
            });
            res.json(data);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Contador de economia de tempo real (Mensagens copiadas / Tours concluídos)
    app.post('/api/customer-voice-test/track-efficiency', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const action = String((req.body && req.body.action) || '').toUpperCase();
            let counters = await getEfficiencyCounters();
            if (action === 'COPY_WHATSAPP') counters = await incrementEfficiencyCounter('scripts_copied');
            else if (action === 'TOUR_COMPLETED') counters = await incrementEfficiencyCounter('tours_completed');
            else if (action === 'RAIOX') counters = await incrementEfficiencyCounter('raiox_runs');
            const rows = await vAll(`SELECT * FROM voice_tickets`);
            res.json({ ok: true, efficiencyStats: computeEfficiencyStats(rows, counters) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Canal Anti-Burocracia ("Achou algum passo burocrático? Sugira simplificar em 1 frase")
    app.post('/api/customer-voice-test/guide-feedback', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const msg = String((req.body && req.body.message) || '').trim();
            const persona = String((req.body && req.body.persona) || '').trim();
            if (msg.length < 3) {
                return res.status(400).json({ error: 'Escreva sua sugestão em pelo menos uma frase curta.' });
            }
            const nowIso = new Date().toISOString();
            const uname = String((req.user && req.user.username) || 'equipe');
            await vRun(
                `INSERT INTO voice_guide_feedback (author_username, author_persona, message, created_at) VALUES (?, ?, ?, ?)`,
                [uname, persona, msg.slice(0, 500), nowIso]
            );
            const isSuper = isSuperAdminUser(req.user);
            const feedbackRows = isSuper
                ? await vAll(`SELECT * FROM voice_guide_feedback ORDER BY id DESC LIMIT 25`)
                : await vAll(`SELECT * FROM voice_guide_feedback WHERE LOWER(author_username) = ? ORDER BY id DESC LIMIT 10`, [uname.toLowerCase()]);
            res.json({ ok: true, guideFeedback: feedbackRows });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/customer-voice-test/guide-feedback/:id', authenticateToken, async (req, res) => {
        try {
            if (!isSuperAdminUser(req.user)) {
                return res.status(403).json({ error: 'Apenas o Administrador pode remover sugestões.' });
            }
            await vRun(`DELETE FROM voice_guide_feedback WHERE id = ?`, [req.params.id]);
            const feedbackRows = await vAll(`SELECT * FROM voice_guide_feedback ORDER BY id DESC LIMIT 25`);
            res.json({ ok: true, guideFeedback: feedbackRows });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    function matchOfficialSellerName(rawNameOrEmail) {
        const raw = String(rawNameOrEmail || '').trim();
        if (!raw) return '';
        const norm = normalizeStem(raw);
        const tokens = norm.split(/\s+/).filter((t) => t.length >= 3);
        // Match by email first
        if (raw.includes('@')) {
            const byMail = OFFICIAL_SELLERS.find((os) => os.email.toLowerCase() === raw.toLowerCase());
            if (byMail) return byMail.name;
        }
        // Match by full or two-token stem (e.g. MELISSA GOMES, GUILHERME BERTOLA, VICTOR GOES)
        const exact = OFFICIAL_SELLERS.find((os) => {
            const osNorm = normalizeStem(os.name.split('(')[0]);
            return osNorm === norm || (tokens.length >= 2 && osNorm.includes(tokens[0]) && osNorm.includes(tokens[1]));
        });
        if (exact) return exact.name;
        // Match by unique first name
        if (tokens.length >= 1) {
            const byFirst = OFFICIAL_SELLERS.filter((os) => normalizeStem(os.name).split(/\s+/)[0] === tokens[0]);
            if (byFirst.length === 1) return byFirst[0].name;
        }
        return '';
    }

    // Busca rápida de Clientes e CNPJ na base oficial de 48.459 clientes do ERP + Projetos MRP + Histórico (100% Read-Only)
    app.get('/api/customer-voice-test/clients-search', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const rawQ = String(req.query.q || '').trim();
            if (rawQ.length < 2) return res.json({ items: [] });

            const termLike = `%${rawQ}%`;
            const digitsQ = cleanDigits(rawQ);
            const digitsLike = digitsQ.length >= 3 ? `%${digitsQ}%` : null;

            const merged = new Map();
            const addCandidate = (item) => {
                const name = String(item.client_name || '').trim();
                const cnpj = formatCnpjCpf(item.cnpj);
                if (!name) return;
                const key = cleanDigits(cnpj) || normalizeStem(name);
                const existing = merged.get(key);
                if (!existing) {
                    merged.set(key, {
                        client_name: name,
                        cnpj,
                        phone: String(item.phone || '').trim(),
                        city_uf: String(item.city_uf || '').trim(),
                        suggested_seller: String(item.suggested_seller || '').trim(),
                        suggested_sku: String(item.suggested_sku || '').trim(),
                        suggested_machine: String(item.suggested_machine || '').trim(),
                        source_badge: item.source_badge || 'Cadastro ERP'
                    });
                } else {
                    if (!existing.cnpj && cnpj) existing.cnpj = cnpj;
                    if (!existing.phone && item.phone) existing.phone = String(item.phone).trim();
                    if (!existing.city_uf && item.city_uf) existing.city_uf = String(item.city_uf).trim();
                    if (!existing.suggested_seller && item.suggested_seller) existing.suggested_seller = item.suggested_seller;
                    if (!existing.suggested_sku && item.suggested_sku) existing.suggested_sku = item.suggested_sku;
                    if (!existing.suggested_machine && item.suggested_machine) existing.suggested_machine = item.suggested_machine;
                }
            };

            // 1) Histórico recente da própria página "Eu Sou Sua Voz"
            const voiceHist = await vAll(
                `SELECT client_name, client_cnpj, client_phone, client_contact_name, seller_name, machine_sku, machine_name
                 FROM voice_tickets
                 WHERE UPPER(client_name) LIKE UPPER(?) OR client_cnpj LIKE ? ${digitsLike ? 'OR client_cnpj_clean LIKE ?' : ''}
                 ORDER BY id DESC LIMIT 6`,
                digitsLike ? [termLike, termLike, digitsLike] : [termLike, termLike]
            );
            voiceHist.forEach((vh) => {
                const phoneLabel = [vh.client_contact_name, vh.client_phone].filter(Boolean).join(' • ');
                addCandidate({
                    client_name: vh.client_name,
                    cnpj: vh.client_cnpj,
                    phone: phoneLabel,
                    suggested_seller: vh.seller_name || '',
                    suggested_sku: vh.machine_sku || '',
                    suggested_machine: vh.machine_name || '',
                    source_badge: 'Cliente c/ Histórico'
                });
            });

            // 2) Projetos no MRP (traz CNPJ + Contato + Vendedor do projeto + Máquina!)
            const prjRows = await mrpReadAll(
                `SELECT * FROM projects
                 WHERE (UPPER(client) LIKE UPPER(?) OR cnpj LIKE ? ${digitsLike ? "OR REPLACE(REPLACE(REPLACE(COALESCE(cnpj,''),'.',''),'/',''),'-','') LIKE ?" : ''})
                 ORDER BY lastUpdate DESC LIMIT 8`,
                digitsLike ? [termLike, termLike, digitsLike] : [termLike, termLike]
            );
            prjRows.filter((p) => !p.is_archived).forEach((p) => {
                let matchedSellerName = '';
                try {
                    const sArr = JSON.parse(p.sellers_json || '[]');
                    if (Array.isArray(sArr) && sArr.length) {
                        const firstEntry = typeof sArr[0] === 'string' ? sArr[0] : (sArr[0].email || sArr[0].name || '');
                        matchedSellerName = matchOfficialSellerName(firstEntry);
                    }
                } catch (e) {}
                const phoneLabel = [p.contact, p.contact_phone].filter(Boolean).join(' • ');
                addCandidate({
                    client_name: p.client,
                    cnpj: p.cnpj || '',
                    phone: phoneLabel,
                    suggested_seller: matchedSellerName,
                    suggested_sku: p.sku || '',
                    suggested_machine: p.project_name || '',
                    source_badge: 'Projeto MRP'
                });
            });

            // 3) Base Oficial de 48.459 Clientes do ERP (erp_clients)
            const erpRows = await mrpReadAll(
                `SELECT razao, fantasia, cnpj, telefone, cidade, uf, representante
                 FROM erp_clients
                 WHERE UPPER(razao) LIKE UPPER(?)
                    OR UPPER(COALESCE(fantasia, '')) LIKE UPPER(?)
                    OR cnpj LIKE ?
                    ${digitsLike ? "OR REPLACE(REPLACE(REPLACE(COALESCE(cnpj,''),'.',''),'/',''),'-','') LIKE ? OR REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(telefone,''),'(',''),')',''),'-',''),' ','') LIKE ?" : ''}
                 LIMIT 14`,
                digitsLike ? [termLike, termLike, termLike, digitsLike, digitsLike] : [termLike, termLike, termLike]
            );
            erpRows.forEach((er) => {
                const cityUf = [er.cidade, er.uf].filter(Boolean).join('/');
                const cleanPhone = (er.telefone && er.telefone !== '@') ? String(er.telefone).trim() : '';
                const matchedSeller = matchOfficialSellerName(er.representante);
                addCandidate({
                    client_name: er.razao || er.fantasia,
                    cnpj: er.cnpj || '',
                    phone: cleanPhone,
                    city_uf: cityUf,
                    suggested_seller: matchedSeller,
                    source_badge: matchedSeller ? `Vendedor ERP: ${matchedSeller.split(' ')[0]}` : 'Cadastro ERP'
                });
            });

            res.json({ items: [...merged.values()].slice(0, 14) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Gestão de Férias & Cobertura Automática de Carteira (Gilson & Vinícius Vidotti)
    app.post('/api/customer-voice-test/vacations', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            if (!canManageVacations(req.user)) {
                return res.status(403).json({ error: 'Apenas a Diretoria (Gilson) ou a Gerência Comercial (Vinícius) podem definir cobertura de férias.' });
            }
            const absentName = String((req.body && req.body.absent_seller_name) || '').trim();
            const coveringName = String((req.body && req.body.covering_seller_name) || '').trim();
            const untilDate = String((req.body && req.body.until_date) || '').trim();
            if (!absentName || !coveringName) {
                return res.status(400).json({ error: 'Selecione o vendedor em férias e o vendedor substituto.' });
            }
            if (absentName === coveringName) {
                return res.status(400).json({ error: 'O vendedor substituto deve ser diferente do vendedor em férias.' });
            }

            const existingRules = await getActiveVacationRules();
            const coveringIsAlsoOnVacation = existingRules.find((r) => r.absent_seller_name === coveringName);
            if (coveringIsAlsoOnVacation) {
                return res.status(400).json({
                    error: `${coveringName} também está marcado em férias. Escolha um substituto que esteja ativo.`
                });
            }

            const absentObj = OFFICIAL_SELLERS.find((s) => s.name === absentName);
            const coveringObj = OFFICIAL_SELLERS.find((s) => s.name === coveringName);
            const absentEmail = absentObj ? absentObj.email : '';
            const coveringEmail = coveringObj ? coveringObj.email : '';
            const nowIso = new Date().toISOString();
            const actor = String(req.user.username || 'Gerência');

            await vRun(
                `INSERT OR REPLACE INTO voice_vacation_rules (
                    absent_seller_name, absent_seller_email, covering_seller_name, covering_seller_email, until_date, active, updated_by, updated_at
                ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
                [absentName, absentEmail, coveringName, coveringEmail, untilDate, actor, nowIso]
            );

            // Transfere automaticamente TODOS os cards em aberto desse vendedor para o substituto, preservando o titular da carteira!
            const openCards = await vAll(
                `SELECT id, seller_name, seller_email, original_seller_name, original_seller_email, timeline_json
                 FROM voice_tickets
                 WHERE is_resolved = 0 AND (seller_name = ? OR original_seller_name = ?)`,
                [absentName, absentName]
            );

            for (const c of openCards) {
                if (c.seller_name === coveringName && c.original_seller_name === absentName) continue;
                let tl = [];
                try { tl = JSON.parse(c.timeline_json || '[]'); } catch (e) { tl = []; }
                tl.push({
                    at: nowIso,
                    type: 'VACATION_REDIRECT',
                    actor,
                    role: 'Gerência Comercial',
                    text: `🏖️ Cobertura de Férias ativada: chamado da carteira de ${absentName} direcionado automaticamente para ${coveringName}${untilDate ? ` (até ${untilDate.split('-').reverse().join('/')})` : ''}.`
                });
                const origName = c.original_seller_name || absentName;
                const origMail = c.original_seller_email || c.seller_email || absentEmail;
                await vRun(
                    `UPDATE voice_tickets
                     SET seller_name = ?, seller_email = ?, original_seller_name = ?, original_seller_email = ?, timeline_json = ?, updated_at = ?
                     WHERE id = ?`,
                    [coveringName, coveringEmail, origName, origMail, JSON.stringify(tl), nowIso, c.id]
                );
            }

            const vacationRules = await getActiveVacationRules();
            res.json({ ok: true, transferred_open_count: openCards.length, vacationRules });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/customer-voice-test/vacations/:absentSeller', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            if (!canManageVacations(req.user)) {
                return res.status(403).json({ error: 'Apenas a Diretoria ou a Gerência Comercial podem encerrar cobertura de férias.' });
            }
            const absentName = decodeURIComponent(String(req.params.absentSeller || '')).trim();
            const nowIso = new Date().toISOString();
            const actor = String(req.user.username || 'Gerência');

            await vRun(`DELETE FROM voice_vacation_rules WHERE absent_seller_name = ?`, [absentName]);

            // Devolve chamados ainda em aberto para o vendedor titular que retornou de férias
            const absentObj = OFFICIAL_SELLERS.find((s) => s.name === absentName);
            const absentEmail = absentObj ? absentObj.email : '';
            const coveredCards = await vAll(
                `SELECT id, seller_name, original_seller_name, original_seller_email, timeline_json
                 FROM voice_tickets
                 WHERE is_resolved = 0 AND original_seller_name = ?`,
                [absentName]
            );
            for (const c of coveredCards) {
                let tl = [];
                try { tl = JSON.parse(c.timeline_json || '[]'); } catch (e) { tl = []; }
                tl.push({
                    at: nowIso,
                    type: 'VACATION_RETURNED',
                    actor,
                    role: 'Gerência Comercial',
                    text: `✅ Retorno de férias: chamado devolvido de ${c.seller_name} para o titular da carteira (${absentName}).`
                });
                await vRun(
                    `UPDATE voice_tickets
                     SET seller_name = ?, seller_email = ?, original_seller_name = '', original_seller_email = '', timeline_json = ?, updated_at = ?
                     WHERE id = ?`,
                    [absentName, c.original_seller_email || absentEmail, JSON.stringify(tl), nowIso, c.id]
                );
            }

            const vacationRules = await getActiveVacationRules();
            res.json({ ok: true, restored_open_count: coveredCards.length, vacationRules });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Busca rápida de SKUs no catálogo de 6.380 itens
    app.get('/api/customer-voice-test/products-search', authenticateToken, requireVoicePilotAccess, (req, res) => {
        const q = normalizeStem(req.query.q || '');
        if (q.length < 2) return res.json({ items: [] });
        const matches = [];
        for (const p of getCatalogProducts()) {
            const hay = normalizeStem(`${p.sku || ''} ${p.name || ''} ${p.vendorCode || ''}`);
            if (hay.includes(q)) {
                matches.push({ sku: p.sku || '', name: p.name || '', group: p.group || '' });
                if (matches.length >= 15) break;
            }
        }
        res.json({ items: matches });
    });

    // Criar novo chamado (seja pela Portaria da Recepcionista em 15s, seja direto pelo Vendedor em 30s!)
    app.post('/api/customer-voice-test/tickets', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const b = req.body || {};
            const clientName = String(b.client_name || '').trim();
            const sellerName = String(b.seller_name || '').trim();
            if (!clientName) return res.status(400).json({ error: 'Informe o Nome / Empresa do cliente.' });
            if (!sellerName) return res.status(400).json({ error: 'Selecione o Vendedor dono do relacionamento com este cliente.' });

            const now = new Date();
            const nowIso = now.toISOString();
            const code = await generateNextVoiceCode();

            const entryChannel = String(b.entry_channel || 'WHATSAPP_DIRETO').trim();
            const callOutcome = String(b.call_outcome || (entryChannel === 'RECEPCAO_TELEFONE' ? 'SELLER_ANSWERED' : 'DIRECT')).trim();
            const topicObj = REQUEST_TOPICS.find((t) => t.code === b.request_topic) || REQUEST_TOPICS[0];
            const targetDept = String(b.target_department || topicObj.defaultDept || 'PECAS').trim();
            const urgObj = URGENCY_LEVELS.find((u) => u.code === b.urgency) || URGENCY_LEVELS[2];

            const sellerObj = OFFICIAL_SELLERS.find((s) => s.name === sellerName);
            const sellerEmail = String(b.seller_email || (sellerObj ? sellerObj.email : '')).trim();
            const deptObj = DEPARTMENTS.find((d) => d.code === targetDept) || DEPARTMENTS[0];

            // Verifica se o vendedor titular está com Regra de Férias ativa (ou se a recepção indicou um substituto pontual)
            const activeVacations = await getActiveVacationRules();
            const vacRule = activeVacations.find((r) => r.absent_seller_name === sellerName);
            const manualCoverName = String(b.covering_seller_name || '').trim();

            let effectiveSellerName = sellerName;
            let effectiveSellerEmail = sellerEmail;
            let originalSellerName = '';
            let originalSellerEmail = '';

            if (vacRule && vacRule.covering_seller_name && vacRule.covering_seller_name !== sellerName) {
                originalSellerName = sellerName;
                originalSellerEmail = sellerEmail;
                effectiveSellerName = vacRule.covering_seller_name;
                const covObj = OFFICIAL_SELLERS.find((s) => s.name === effectiveSellerName);
                effectiveSellerEmail = vacRule.covering_seller_email || (covObj ? covObj.email : '');
            } else if (callOutcome === 'SELLER_ABSENT_COVERED' && manualCoverName && manualCoverName !== sellerName) {
                originalSellerName = sellerName;
                originalSellerEmail = sellerEmail;
                effectiveSellerName = manualCoverName;
                const covObj = OFFICIAL_SELLERS.find((s) => s.name === effectiveSellerName);
                effectiveSellerEmail = covObj ? covObj.email : '';
            }

            // Rede de segurança: se a recepcionista digitou a Razão Social exata sem clicar na lista, puxa o CNPJ automaticamente do ERP
            let resolvedCnpj = String(b.client_cnpj || '').trim();
            if (!resolvedCnpj && clientName.length >= 3) {
                const exactErp = await mrpReadAll(
                    `SELECT cnpj FROM erp_clients WHERE UPPER(TRIM(razao)) = UPPER(TRIM(?)) AND COALESCE(cnpj, '') <> '' LIMIT 1`,
                    [clientName]
                );
                if (exactErp.length && exactErp[0].cnpj) {
                    resolvedCnpj = String(exactErp[0].cnpj).trim();
                }
            }

            // NOVA REGRA ANTI-BUROCRACIA:
            // Se foi ligação na Recepção e o vendedor ATENDEU NA HORA (sem marcar que precisa abrir ação p/ outro setor),
            // pontua +1 no Placar de Acolhimento e JÁ NASCE CONCLUÍDO (não polui a Coluna 1 com card inútil!).
            const answeredAndResolvedOnPhone =
                entryChannel === 'RECEPCAO_TELEFONE' &&
                callOutcome === 'SELLER_ANSWERED' &&
                !b.keep_open_card;

            const sendDirectlyToDept = !!b.route_to_department_now && callOutcome !== 'SELLER_BUSY_CALLBACK' && callOutcome !== 'SELLER_ASKED_TRANSFER';
            const initialStage = answeredAndResolvedOnPhone ? 3 : (sendDirectlyToDept ? 2 : 1);
            const initialResolved = answeredAndResolvedOnPhone ? 1 : 0;
            const initialResolvedAt = answeredAndResolvedOnPhone ? nowIso : '';
            const autoInformedNote = answeredAndResolvedOnPhone
                ? 'Atendido prontamente pelo vendedor no telefone (registrado apenas para crédito no Placar de Acolhimento).'
                : '';

            const needsCallback = callOutcome === 'SELLER_BUSY_CALLBACK' || callOutcome === 'SELLER_ASKED_TRANSFER' || callOutcome === 'SELLER_ABSENT_COVERED';
            const callbackDueAt = needsCallback ? addMinutesIso(now, 30) : '';
            const callbackCompletedAt = callOutcome === 'SELLER_ANSWERED' ? nowIso : '';

            const slaDueAt = addHoursIso(now, urgObj.slaHours);
            const nextFollowupAt = addHoursIso(now, urgObj.followupDays * 24);

            const actor = String(b.actor_label || req.user.username || 'Sistema').trim();
            const role = String(b.simulated_role || 'Equipe').trim();

            const timeline = [];
            if (entryChannel === 'RECEPCAO_TELEFONE') {
                if (originalSellerName) {
                    const covStatus = callOutcome === 'SELLER_ANSWERED'
                        ? `${effectiveSellerName} atendeu o cliente na hora.`
                        : `cronômetro de retorno (30 min) aberto na fila de ${effectiveSellerName}.`;
                    timeline.push({
                        at: nowIso,
                        type: 'RECEPTION_COVERED',
                        actor: b.receptionist_name || actor,
                        role: 'Recepção / Telefone',
                        text: `🏖️ Cobertura de Férias/Ausência: cliente da carteira de ${originalSellerName} direcionado automaticamente para ${effectiveSellerName} (${covStatus})`
                    });
                } else if (callOutcome === 'SELLER_ASKED_TRANSFER') {
                    timeline.push({
                        at: nowIso,
                        type: 'RECEPTION_TRANSFER_ALERT',
                        actor: b.receptionist_name || actor,
                        role: 'Recepção / Telefone',
                        text: `🚨 Ligação registrada na Recepção para ${sellerName}: vendedor pediu p/ transferir sem falar com o cliente. O card permaneceu sob responsabilidade de ${sellerName} e foi registrado no Placar da Gerência.`
                    });
                } else if (callOutcome === 'SELLER_BUSY_CALLBACK') {
                    timeline.push({
                        at: nowIso,
                        type: 'RECEPTION_CALLBACK',
                        actor: b.receptionist_name || actor,
                        role: 'Recepção / Telefone',
                        text: `📞 Ligação registrada na Recepção: ${sellerName} não pôde atender no momento. Cronômetro de retorno obrigatório (30 min) iniciado!`
                    });
                } else if (callOutcome === 'SELLER_ABSENT_COVERED') {
                    timeline.push({
                        at: nowIso,
                        type: 'RECEPTION_COVERED',
                        actor: b.receptionist_name || actor,
                        role: 'Recepção / Telefone',
                        text: `🟣 Ligação registrada na Recepção: ${sellerName} ausente — cobertura acionada.`
                    });
                } else {
                    timeline.push({
                        at: nowIso,
                        type: 'RECEPTION_ANSWERED',
                        actor: b.receptionist_name || actor,
                        role: 'Recepção / Telefone',
                        text: answeredAndResolvedOnPhone
                            ? `🟢 Ligação atendida na hora por ${effectiveSellerName}: pontuado no Placar de Acolhimento e encerrado automaticamente sem gerar burocracia.`
                            : `🟢 Ligação registrada na Recepção: ${effectiveSellerName} acolheu prontamente o cliente na linha!`
                    });
                }
            } else {
                timeline.push({
                    at: nowIso,
                    type: 'CREATED',
                    actor,
                    role,
                    text: originalSellerName
                        ? `🏖️ Solicitação aberta p/ cliente da carteira de ${originalSellerName} (em férias) — direcionada automaticamente p/ ${effectiveSellerName}${sendDirectlyToDept ? ` e enviada para ${deptObj.label}` : ''}.`
                        : `📣 Solicitação aberta ("Eu Sou Sua Voz Aqui")${sendDirectlyToDept ? ` e direcionada para ${deptObj.label}` : ''}.`
                });
            }

            const result = await vRun(
                `INSERT INTO voice_tickets (
                    ticket_code, stage, is_resolved, entry_channel, receptionist_name, call_outcome,
                    callback_due_at, callback_completed_at, client_name, client_cnpj, client_cnpj_clean,
                    client_contact_name, client_phone, client_whatsapp_e164, seller_name, seller_email,
                    original_seller_name, original_seller_email,
                    request_topic, target_department, urgency, machine_sku, machine_name, machine_serial,
                    erp_order_or_nf, linked_mrp_ref, customer_question, seller_triage_notes,
                    department_owner_name, department_response, client_informed_note, sla_due_at, next_followup_at,
                    tecfagchat_deal_id, tecfagchat_conversation_id, tecfagchat_contact_id, tecfagchat_account_id, tecfagchat_operator_id,
                    timeline_json, created_at, updated_at, resolved_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    code,
                    initialStage,
                    initialResolved,
                    entryChannel,
                    String(b.receptionist_name || '').trim(),
                    callOutcome,
                    callbackDueAt,
                    callbackCompletedAt,
                    clientName,
                    resolvedCnpj,
                    cleanDigits(resolvedCnpj),
                    String(b.client_contact_name || '').trim(),
                    String(b.client_phone || '').trim(),
                    normalizePhoneE164(b.client_phone),
                    effectiveSellerName,
                    effectiveSellerEmail,
                    originalSellerName,
                    originalSellerEmail,
                    topicObj.code,
                    targetDept,
                    urgObj.code,
                    String(b.machine_sku || '').trim(),
                    String(b.machine_name || '').trim(),
                    String(b.machine_serial || '').trim(),
                    String(b.erp_order_or_nf || '').trim(),
                    String(b.linked_mrp_ref || '').trim(),
                    String(b.customer_question || 'Atendimento telefônico via Recepção.').trim(),
                    String(b.seller_triage_notes || '').trim(),
                    deptObj.leader,
                    autoInformedNote,
                    slaDueAt,
                    nextFollowupAt,
                    String(b.tecfagchat_deal_id || '').trim(),
                    String(b.tecfagchat_conversation_id || '').trim(),
                    String(b.tecfagchat_contact_id || '').trim(),
                    String(b.tecfagchat_account_id || '').trim(),
                    String(b.tecfagchat_operator_id || '').trim(),
                    JSON.stringify(timeline),
                    nowIso,
                    nowIso,
                    initialResolvedAt
                ]
            );

            const created = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [result.lastID]);
            res.json({ success: true, ticket: hydrateTicketRow(created) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Registrar que o Vendedor ligou de volta para o cliente (para parar o relógio de 30 min da Recepção)
    app.post('/api/customer-voice-test/tickets/:id/confirm-callback', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const row = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [req.params.id]);
            if (!row) return res.status(404).json({ error: 'Chamado não encontrado.' });

            const nowIso = new Date().toISOString();
            const b = req.body || {};
            const note = String(b.triage_note || '').trim();
            if (!note) {
                return res.status(400).json({ error: 'Registre brevemente o que conversou com o cliente ao retornar a ligação.' });
            }

            let timeline = [];
            try { timeline = JSON.parse(row.timeline_json || '[]'); } catch (e) {}
            timeline.push({
                at: nowIso,
                type: 'CALLBACK_DONE',
                actor: b.actor_label || row.seller_name,
                role: b.simulated_role || 'Comercial',
                text: `📞 Retorno telefônico ao cliente realizado! Relato: "${note}"`
            });

            const mergedNotes = [row.seller_triage_notes, note].filter(Boolean).join(' • ');
            await vRun(
                `UPDATE voice_tickets SET callback_completed_at = ?, seller_triage_notes = ?, timeline_json = ?, updated_at = ? WHERE id = ?`,
                [nowIso, mergedNotes, JSON.stringify(timeline), nowIso, row.id]
            );
            const updated = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [row.id]);
            res.json({ success: true, ticket: hydrateTicketRow(updated) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Salvar / Editar dados do chamado
    app.put('/api/customer-voice-test/tickets/:id', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const row = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [req.params.id]);
            if (!row) return res.status(404).json({ error: 'Chamado não encontrado.' });

            const b = req.body || {};
            const nowIso = new Date().toISOString();
            const targetDept = b.target_department !== undefined ? String(b.target_department).trim() : row.target_department;
            const deptObj = DEPARTMENTS.find((d) => d.code === targetDept) || DEPARTMENTS[0];

            let timeline = [];
            try { timeline = JSON.parse(row.timeline_json || '[]'); } catch (e) {}
            if (b.log_message) {
                timeline.push({
                    at: nowIso,
                    type: 'UPDATED',
                    actor: b.actor_label || req.user.username,
                    role: b.simulated_role || 'Equipe',
                    text: String(b.log_message)
                });
            }

            const newCnpj = b.client_cnpj !== undefined ? String(b.client_cnpj).trim() : row.client_cnpj;
            const newPhone = b.client_phone !== undefined ? String(b.client_phone).trim() : row.client_phone;

            await vRun(
                `UPDATE voice_tickets SET
                    client_name = ?,
                    client_cnpj = ?,
                    client_cnpj_clean = ?,
                    client_contact_name = ?,
                    client_phone = ?,
                    client_whatsapp_e164 = ?,
                    seller_name = ?,
                    seller_email = ?,
                    request_topic = ?,
                    target_department = ?,
                    urgency = ?,
                    machine_sku = ?,
                    machine_name = ?,
                    machine_serial = ?,
                    erp_order_or_nf = ?,
                    linked_mrp_ref = ?,
                    customer_question = ?,
                    seller_triage_notes = ?,
                    department_owner_name = ?,
                    department_response = ?,
                    client_informed_note = ?,
                    tecfagchat_deal_id = ?,
                    tecfagchat_conversation_id = ?,
                    timeline_json = ?,
                    updated_at = ?
                WHERE id = ?`,
                [
                    b.client_name !== undefined ? String(b.client_name).trim() : row.client_name,
                    newCnpj,
                    cleanDigits(newCnpj),
                    b.client_contact_name !== undefined ? String(b.client_contact_name).trim() : row.client_contact_name,
                    newPhone,
                    normalizePhoneE164(newPhone),
                    b.seller_name !== undefined ? String(b.seller_name).trim() : row.seller_name,
                    b.seller_email !== undefined ? String(b.seller_email).trim() : row.seller_email,
                    b.request_topic !== undefined ? String(b.request_topic).trim() : row.request_topic,
                    targetDept,
                    b.urgency !== undefined ? String(b.urgency).trim() : row.urgency,
                    b.machine_sku !== undefined ? String(b.machine_sku).trim() : row.machine_sku,
                    b.machine_name !== undefined ? String(b.machine_name).trim() : row.machine_name,
                    b.machine_serial !== undefined ? String(b.machine_serial).trim() : row.machine_serial,
                    b.erp_order_or_nf !== undefined ? String(b.erp_order_or_nf).trim() : row.erp_order_or_nf,
                    b.linked_mrp_ref !== undefined ? String(b.linked_mrp_ref).trim() : row.linked_mrp_ref,
                    b.customer_question !== undefined ? String(b.customer_question).trim() : row.customer_question,
                    b.seller_triage_notes !== undefined ? String(b.seller_triage_notes).trim() : row.seller_triage_notes,
                    b.department_owner_name !== undefined ? String(b.department_owner_name).trim() : (row.department_owner_name || deptObj.leader),
                    b.department_response !== undefined ? String(b.department_response).trim() : row.department_response,
                    b.client_informed_note !== undefined ? String(b.client_informed_note).trim() : row.client_informed_note,
                    b.tecfagchat_deal_id !== undefined ? String(b.tecfagchat_deal_id).trim() : row.tecfagchat_deal_id,
                    b.tecfagchat_conversation_id !== undefined ? String(b.tecfagchat_conversation_id).trim() : row.tecfagchat_conversation_id,
                    JSON.stringify(timeline),
                    nowIso,
                    row.id
                ]
            );

            const updated = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [row.id]);
            res.json({ success: true, ticket: hydrateTicketRow(updated) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Avançar Etapa com Travas de Disciplina ("Dono Único até o Fim")
    app.post('/api/customer-voice-test/tickets/:id/advance', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const row = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [req.params.id]);
            if (!row) return res.status(404).json({ error: 'Chamado não encontrado.' });

            const hydrated = hydrateTicketRow(row);
            const b = req.body || {};
            const actor = String(b.actor_label || req.user.username || 'Sistema').trim();
            const role = String(b.simulated_role || 'Equipe').trim();
            const nowIso = new Date().toISOString();
            let timeline = hydrated.timeline || [];

            const deptObj = DEPARTMENTS.find((d) => d.code === row.target_department) || DEPARTMENTS[0];

            if (row.stage === 1) {
                // Trava 1: Se veio da Recepção com retorno telefônico pendente (ou empurrou ramal), o vendedor TEM que falar com o cliente antes!
                if (hydrated.callback_pending) {
                    return res.status(400).json({
                        error: '📞 Disciplina "Eu Sou Sua Voz": este cliente ligou na Recepção e ainda não recebeu o retorno do vendedor. Fale com o cliente e clique em "Confirmar Retorno" antes de despachar ao setor!'
                    });
                }
                if (!String(row.customer_question || '').trim()) {
                    return res.status(400).json({ error: 'Descreva claramente a necessidade do cliente antes de enviar ao departamento.' });
                }
                timeline.push({
                    at: nowIso,
                    type: 'ROUTED_TO_DEPT',
                    actor,
                    role,
                    text: `📨 Solicitação acolhida pelo vendedor e enviada para ${deptObj.label} (${deptObj.leader}).`
                });
                await vRun(
                    `UPDATE voice_tickets SET stage = 2, department_owner_name = ?, timeline_json = ?, updated_at = ? WHERE id = ?`,
                    [row.department_owner_name || deptObj.leader, JSON.stringify(timeline), nowIso, row.id]
                );
            } else if (row.stage === 2) {
                // Fluxo enxuto de 3 etapas: o setor já resolve e entrega direto em 1 único passo para a Coluna 3 (Avisar Cliente)!
                if (!String(row.department_response || '').trim()) {
                    return res.status(400).json({
                        error: '⚠️ Preencha o campo "Resposta / Solução do Departamento" para que o vendedor tenha a resposta exata para passar ao cliente!'
                    });
                }
                timeline.push({
                    at: nowIso,
                    type: 'DEPT_READY',
                    actor,
                    role,
                    text: `💬 Solução entregue pelo setor (${deptObj.label})! Card devolvido à Coluna 3 para o vendedor (${row.seller_name}) dar o retorno final ao cliente.`
                });
                await vRun(
                    `UPDATE voice_tickets SET stage = 3, department_owner_name = ?, timeline_json = ?, updated_at = ? WHERE id = ?`,
                    [actor || row.department_owner_name || deptObj.leader, JSON.stringify(timeline), nowIso, row.id]
                );
            } else if (row.stage >= 3) {
                // Trava Final (FECHAMENTO NA PONTA): O setor NÃO encerra sozinho — exige confirmação de que o cliente foi informado!
                if (!String(row.client_informed_note || '').trim()) {
                    return res.status(400).json({
                        error: '🏁 Trava "Eu Sou Sua Voz Aqui": confirme como o cliente foi informado no campo "Confirmação Final" antes de concluir!'
                    });
                }
                timeline.push({
                    at: nowIso,
                    type: 'RESOLVED',
                    actor,
                    role,
                    text: `🏁 Ciclo 100% fechado no cliente por ${actor}: "${row.client_informed_note}"`
                });
                await vRun(
                    `UPDATE voice_tickets SET stage = 3, is_resolved = 1, resolved_at = ?, timeline_json = ?, updated_at = ? WHERE id = ?`,
                    [nowIso, JSON.stringify(timeline), nowIso, row.id]
                );
            }

            const updated = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [row.id]);
            res.json({ success: true, ticket: hydrateTicketRow(updated) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Devolver Etapa Anterior (ex: Vendedor pede complemento ao Setor ou Setor pede foto/N.S. ao Vendedor)
    app.post('/api/customer-voice-test/tickets/:id/return-stage', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const row = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [req.params.id]);
            if (!row) return res.status(404).json({ error: 'Chamado não encontrado.' });
            const b = req.body || {};
            const reason = String(b.reason || '').trim();
            if (!reason) return res.status(400).json({ error: 'Informe o motivo ou dado adicional solicitado.' });

            const targetStage = Math.max(1, Number(row.stage) - 1);
            const nowIso = new Date().toISOString();
            let timeline = [];
            try { timeline = JSON.parse(row.timeline_json || '[]'); } catch (e) {}
            timeline.push({
                at: nowIso,
                type: 'RETURNED',
                actor: b.actor_label || req.user.username,
                role: b.simulated_role || 'Equipe',
                text: `↩️ Retornado para Etapa ${targetStage}: ${reason}`
            });

            await vRun(
                `UPDATE voice_tickets SET stage = ?, is_resolved = 0, timeline_json = ?, updated_at = ? WHERE id = ?`,
                [targetStage, JSON.stringify(timeline), nowIso, row.id]
            );
            const updated = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [row.id]);
            res.json({ success: true, ticket: hydrateTicketRow(updated) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Upload de Anexo (Print do WhatsApp, Foto da Peça, Vídeo curto ou PDF)
    app.post('/api/customer-voice-test/tickets/:id/upload-attachment', authenticateToken, requireVoicePilotAccess, upload.single('attachment_file'), async (req, res) => {
        try {
            const row = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [req.params.id]);
            if (!row) return res.status(404).json({ error: 'Chamado não encontrado.' });
            if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado.' });

            const origName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
            const safeExt = path.extname(origName).replace(/[^a-zA-Z0-9.]/g, '') || '.bin';
            const savedName = `voz_${row.id}_${Date.now()}${safeExt}`;
            fs.writeFileSync(path.join(VOICE_ATTACH_DIR, savedName), req.file.buffer);

            const nowIso = new Date().toISOString();
            let timeline = [];
            try { timeline = JSON.parse(row.timeline_json || '[]'); } catch (e) {}
            timeline.push({
                at: nowIso,
                type: 'ATTACHMENT',
                actor: req.body.actor_label || req.user.username,
                role: req.body.simulated_role || 'Equipe',
                text: `📎 Anexo adicionado: "${origName}"`
            });

            await vRun(
                `UPDATE voice_tickets SET attachment_filename = ?, attachment_original_name = ?, timeline_json = ?, updated_at = ? WHERE id = ?`,
                [savedName, origName, JSON.stringify(timeline), nowIso, row.id]
            );
            const updated = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [row.id]);
            res.json({ success: true, ticket: hydrateTicketRow(updated) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/customer-voice-test/tickets/:id/attachment', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const row = await vGet(`SELECT attachment_filename, attachment_original_name FROM voice_tickets WHERE id = ?`, [req.params.id]);
            if (!row || !row.attachment_filename) return res.status(404).send('Anexo não encontrado.');
            const fullPath = path.join(VOICE_ATTACH_DIR, path.basename(row.attachment_filename));
            if (!fs.existsSync(fullPath)) return res.status(404).send('Arquivo físico não encontrado.');
            res.sendFile(fullPath);
        } catch (err) {
            res.status(500).send(err.message);
        }
    });

    // Comentário na Linha do Tempo Única
    app.post('/api/customer-voice-test/tickets/:id/comment', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const row = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [req.params.id]);
            if (!row) return res.status(404).json({ error: 'Chamado não encontrado.' });
            const b = req.body || {};
            const text = String(b.text || '').trim();
            if (!text) return res.status(400).json({ error: 'Digite uma mensagem.' });

            const nowIso = new Date().toISOString();
            let timeline = [];
            try { timeline = JSON.parse(row.timeline_json || '[]'); } catch (e) {}
            timeline.push({
                at: nowIso,
                type: 'COMMENT',
                actor: b.actor_label || req.user.username,
                role: b.simulated_role || 'Equipe',
                text
            });

            await vRun(`UPDATE voice_tickets SET timeline_json = ?, updated_at = ? WHERE id = ?`, [JSON.stringify(timeline), nowIso, row.id]);
            const updated = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [row.id]);
            res.json({ success: true, ticket: hydrateTicketRow(updated) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/customer-voice-test/tickets/:id', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            await vRun(`DELETE FROM voice_tickets WHERE id = ?`, [req.params.id]);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // =========================================================================
    // ROTAS DA FASE 1 — CENTRAL DA RECEPÇÃO (LIGAÇÕES 5s + BALCÃO + PROTOCOLO + CONTATOS)
    // =========================================================================
    app.post('/api/customer-voice-test/reception/calls', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const b = req.body || {};
            const clientName = String(b.client_name || '').trim();
            if (!clientName) return res.status(400).json({ error: 'Informe o Cliente ou quem ligou.' });

            // Suporta tanto ligação procurando um Vendedor quanto ligação pedindo DIRETO um Setor (Financeiro, Assistência, Peças...)
            let targetType = String(b.target_type || '').toUpperCase() === 'SECTOR' ? 'SECTOR' : 'SELLER';
            let targetSectorCode = String(b.target_sector_code || '').trim();
            let sellerName = String(b.seller_name || '').trim();
            let accountSellerName = String(b.account_seller_name || '').trim();

            const rawUnifiedTarget = String(b.call_target || '').trim();
            if (rawUnifiedTarget.startsWith('SECTOR:')) {
                targetType = 'SECTOR';
                targetSectorCode = rawUnifiedTarget.slice('SECTOR:'.length).trim();
            } else if (rawUnifiedTarget.startsWith('SELLER:')) {
                targetType = 'SELLER';
                sellerName = rawUnifiedTarget.slice('SELLER:'.length).trim();
            }

            if (targetType === 'SECTOR') {
                const secObj = DEPARTMENTS.find((d) => d.code === targetSectorCode) || DEPARTMENTS[0];
                targetSectorCode = secObj.code;
                sellerName = `Direto: ${secObj.label}`;
            } else {
                if (!sellerName) return res.status(400).json({ error: 'Selecione quem o cliente procurou (Setor ou Vendedor).' });
                targetSectorCode = '';
                if (!accountSellerName) accountSellerName = sellerName;
            }

            const topicObj = REQUEST_TOPICS.find((t) => t.code === b.topic_code) || REQUEST_TOPICS[0];
            const outcomeCode = normalizeCallOutcomeCode(b.outcome_code);
            let passedSectorCode = '';
            let coveredByTarget = '';
            if (outcomeCode === 'PASSED_TO_SECTOR') {
                const chosenDept = DEPARTMENTS.find((d) => d.code === b.passed_sector_code);
                passedSectorCode = chosenDept ? chosenDept.code : (topicObj.defaultDept || 'PECAS');
            } else if (outcomeCode === 'ABSENT_VACATION') {
                coveredByTarget = String(b.covered_by_target || '').trim();
                if (!coveredByTarget) {
                    return res.status(400).json({ error: 'Em Externo / Férias, selecione como o cliente foi atendido (Recado, Outro Vendedor ou Setor).' });
                }
                if (coveredByTarget.startsWith('SECTOR:')) {
                    const secCode = coveredByTarget.slice('SECTOR:'.length).trim();
                    const chosenDept = DEPARTMENTS.find((d) => d.code === secCode);
                    if (chosenDept) passedSectorCode = chosenDept.code;
                }
            }

            // Rede de segurança: puxa CNPJ e Vendedor da Conta automaticamente da base de 48.459 clientes do ERP
            let resolvedCnpj = formatCnpjCpf(b.client_cnpj || '');
            if ((!resolvedCnpj || !accountSellerName) && clientName.length >= 3) {
                const exactErp = await mrpReadAll(
                    `SELECT cnpj, representante FROM erp_clients
                     WHERE (UPPER(TRIM(razao)) = UPPER(TRIM(?)) OR UPPER(TRIM(COALESCE(fantasia,''))) = UPPER(TRIM(?)))
                     LIMIT 1`,
                    [clientName, clientName]
                );
                if (exactErp.length) {
                    if (!resolvedCnpj && exactErp[0].cnpj) {
                        resolvedCnpj = formatCnpjCpf(exactErp[0].cnpj);
                    }
                    if (!accountSellerName && exactErp[0].representante) {
                        accountSellerName = matchOfficialSellerName(exactErp[0].representante) || '';
                    }
                }
            }

            const isFollowupComplaint = b.is_followup_complaint ? 1 : 0;
            const nowIso = new Date().toISOString();
            const ins = await vRun(
                `INSERT INTO reception_call_logs (
                    client_name, client_cnpj, caller_info, seller_name, topic_code, outcome_code, passed_sector_code,
                    target_type, target_sector_code, account_seller_name, is_followup_complaint, covered_by_target, created_at, created_by
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    clientName,
                    resolvedCnpj,
                    String(b.caller_info || '').trim(),
                    sellerName,
                    topicObj.code,
                    outcomeCode,
                    passedSectorCode,
                    targetType,
                    targetSectorCode,
                    accountSellerName,
                    isFollowupComplaint,
                    coveredByTarget,
                    nowIso,
                    String(req.user.username || 'Recepção')
                ]
            );
            const created = await vGet(`SELECT * FROM reception_call_logs WHERE id = ?`, [ins.lastID]);
            res.json({ ok: true, call: created });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/customer-voice-test/reception/calls/:id', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            await vRun(`DELETE FROM reception_call_logs WHERE id = ?`, [req.params.id]);
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Registrar motivo real da espera presencial na Recepção (sem abrir alerta falso para vendedor deslogado)
    app.post('/api/customer-voice-test/reception/walkins/:id/bottleneck', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const w = await vGet(`SELECT * FROM reception_walkins WHERE id = ?`, [req.params.id]);
            if (!w) return res.status(404).json({ error: 'Registro de balcão não encontrado.' });
            const b = req.body || {};
            const bottleneck = String(b.bottleneck_reason || '').trim();
            if (!bottleneck) return res.status(400).json({ error: 'Selecione ou informe o motivo da espera.' });
            const updatedNotes = b.notes !== undefined ? String(b.notes).trim() : (w.notes || bottleneck);
            await vRun(
                `UPDATE reception_walkins SET bottleneck_reason = ?, notes = ? WHERE id = ?`,
                [bottleneck, updatedNotes, w.id]
            );
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/customer-voice-test/reception/walkins', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const b = req.body || {};
            const clientName = String(b.client_name || '').trim();
            if (!clientName) return res.status(400).json({ error: 'Informe o Nome da Empresa / Cliente.' });
            const purposeObj = WALKIN_PURPOSES.find((p) => p.code === b.visit_purpose) || WALKIN_PURPOSES[0];
            const nowIso = new Date().toISOString();
            await vRun(
                `INSERT INTO reception_walkins (
                    client_name, client_cnpj, visitor_person_name, visit_purpose, contract_or_order, machine_desc,
                    assigned_area, seller_name, status, notes, arrived_at, created_by
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'WAITING', ?, ?, ?)`,
                [
                    clientName,
                    formatCnpjCpf(b.client_cnpj || ''),
                    String(b.visitor_person_name || '').trim(),
                    purposeObj.code,
                    String(b.contract_or_order || '').trim(),
                    String(b.machine_desc || '').trim(),
                    String(b.assigned_area || purposeObj.defaultArea).trim(),
                    String(b.seller_name || '').trim(),
                    String(b.notes || '').trim(),
                    nowIso,
                    String(req.user.username || 'Recepção')
                ]
            );
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // 1 Clique na Recepção: "🚨 Travou — Acionar Vendedor" (ex: cliente esperando máquina no balcão c/ pendência no Financeiro!)
    app.post('/api/customer-voice-test/reception/walkins/:id/escalate-seller', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const w = await vGet(`SELECT * FROM reception_walkins WHERE id = ?`, [req.params.id]);
            if (!w) return res.status(404).json({ error: 'Registro de balcão não encontrado.' });

            const b = req.body || {};
            const chosenSeller = String(b.seller_name || w.seller_name || '').trim();
            if (!chosenSeller) {
                return res.status(400).json({ error: 'Selecione qual Vendedor deve ser acionado para destravar este atendimento.' });
            }
            const reason = String(b.reason || w.notes || 'Cliente aguardando presencialmente na Recepção precisando de liberação/apoio.').trim();

            const activeVacations = await getActiveVacationRules();
            const vacRule = activeVacations.find((r) => r.absent_seller_name === chosenSeller);
            const effectiveSeller = (vacRule && vacRule.covering_seller_name) ? vacRule.covering_seller_name : chosenSeller;
            const origSeller = (vacRule && vacRule.covering_seller_name && vacRule.covering_seller_name !== chosenSeller) ? chosenSeller : '';
            const effObj = OFFICIAL_SELLERS.find((s) => s.name === effectiveSeller);
            const origObj = OFFICIAL_SELLERS.find((s) => s.name === origSeller);

            const now = new Date();
            const nowIso = now.toISOString();
            const waitMins = Math.max(1, Math.round((now.getTime() - new Date(w.arrived_at).getTime()) / 60000));
            const code = await generateNextVoiceCode();

            const purposeMap = {
                RETIRADA_PECA: { topic: 'PECA_REPOSICAO', dept: 'PECAS' },
                MAQUINA_MANUTENCAO: { topic: 'DIFICULDADE_USO_TECNICA', dept: 'ASSISTENCIA' },
                MAQUINA_NOVA: { topic: 'FINANCEIRO_BOLETO_NF', dept: 'FINANCEIRO' },
                VISITA_COMERCIAL: { topic: 'CONTRATO_PEDIDO', dept: 'BACKOFFICE' }
            };
            const mapped = purposeMap[w.visit_purpose] || purposeMap.MAQUINA_NOVA;
            const deptObj = DEPARTMENTS.find((d) => d.code === mapped.dept) || DEPARTMENTS[0];

            const visitorTxt = w.visitor_person_name ? ` (Portador na recepção: ${w.visitor_person_name})` : '';
            const questionTxt = `🪑 CLIENTE AGUARDANDO NA RECEPÇÃO (${waitMins} min)${visitorTxt}: ${reason}`;
            const timeline = [{
                at: nowIso,
                type: 'RECEPTION_WALKIN_ESCALATED',
                actor: String(req.user.username || 'Recepção'),
                role: 'Balcão da Recepção',
                text: `🚨 Cliente presencial na Recepção há ${waitMins} min (${w.contract_or_order || 's/ nº'} • ${w.machine_desc || ''}). Vendedor ${effectiveSeller} acionado para destravar com urgência!`
            }];

            const ins = await vRun(
                `INSERT INTO voice_tickets (
                    ticket_code, stage, is_resolved, entry_channel, receptionist_name, call_outcome,
                    callback_due_at, callback_completed_at, client_name, client_cnpj, client_cnpj_clean,
                    client_contact_name, client_phone, client_whatsapp_e164, seller_name, seller_email,
                    original_seller_name, original_seller_email,
                    request_topic, target_department, urgency, machine_sku, machine_name, machine_serial,
                    erp_order_or_nf, linked_mrp_ref, customer_question, seller_triage_notes,
                    department_owner_name, department_response, client_informed_note, sla_due_at, next_followup_at,
                    timeline_json, created_at, updated_at, resolved_at
                ) VALUES (?, 1, 0, 'BALCAO_RECEPCAO', 'Recepção Tecfag', 'DIRECT', '', ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?, 'URGENTE', '', ?, '', ?, '', ?, '', ?, '', '', ?, ?, ?, ?, ?, '')`,
                [
                    code,
                    nowIso,
                    w.client_name,
                    w.client_cnpj || '',
                    cleanDigits(w.client_cnpj),
                    w.visitor_person_name || '',
                    effectiveSeller,
                    effObj ? effObj.email : '',
                    origSeller,
                    origObj ? origObj.email : '',
                    mapped.topic,
                    mapped.dept,
                    w.machine_desc || '',
                    w.contract_or_order || '',
                    questionTxt,
                    deptObj.leader,
                    addHoursIso(now, 2),
                    addHoursIso(now, 24),
                    JSON.stringify(timeline),
                    nowIso,
                    nowIso
                ]
            );

            await vRun(
                `UPDATE reception_walkins SET status = 'ESCALATED_SELLER', seller_name = ?, linked_ticket_id = ?, notes = ? WHERE id = ?`,
                [effectiveSeller, ins.lastID, reason, w.id]
            );
            const created = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [ins.lastID]);
            res.json({ ok: true, ticket: hydrateTicketRow(created) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/customer-voice-test/reception/walkins/:id/checkout', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const w = await vGet(`SELECT * FROM reception_walkins WHERE id = ?`, [req.params.id]);
            if (!w) return res.status(404).json({ error: 'Registro não encontrado.' });
            const now = new Date();
            const waitMins = Math.max(1, Math.round((now.getTime() - new Date(w.arrived_at).getTime()) / 60000));
            await vRun(
                `UPDATE reception_walkins SET status = 'COMPLETED', departed_at = ?, wait_minutes = ? WHERE id = ?`,
                [now.toISOString(), waitMins, w.id]
            );
            res.json({ ok: true, wait_minutes: waitMins });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/customer-voice-test/reception/walkins/:id', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            await vRun(`DELETE FROM reception_walkins WHERE id = ?`, [req.params.id]);
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Protocolo de Recebimentos (FedEx Comex, Cartório, Mercado Livre, Correios/Apoio Doca, Cartões RH, Contas)
    app.post('/api/customer-voice-test/reception/deliveries', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const b = req.body || {};
            const desc = String(b.description || '').trim();
            if (!desc) return res.status(400).json({ error: 'Descreva o envelope, documento ou volume recebido.' });
            const catObj = DELIVERY_CATEGORIES.find((c) => c.code === b.category) || DELIVERY_CATEGORIES[0];
            const recObj = RECEPTION_RECIPIENTS.find((r) => r.key === (b.recipient_key || catObj.defaultRecipient)) || RECEPTION_RECIPIENTS[0];
            const nowIso = new Date().toISOString();
            await vRun(
                `INSERT INTO reception_deliveries (
                    category, sender_or_carrier, description, recipient_key, recipient_label, status, received_at, received_by
                ) VALUES (?, ?, ?, ?, ?, 'PENDING_PICKUP', ?, ?)`,
                [
                    catObj.code,
                    String(b.sender_or_carrier || '').trim(),
                    desc,
                    recObj.key,
                    recObj.label,
                    nowIso,
                    String(req.user.username || 'Recepção')
                ]
            );
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/customer-voice-test/reception/deliveries/:id/pickup', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const pickedBy = String((req.body && req.body.picked_up_by) || req.user.username || 'Destinatário').trim();
            await vRun(
                `UPDATE reception_deliveries SET status = 'DELIVERED', picked_up_by = ?, delivered_at = ? WHERE id = ?`,
                [pickedBy, new Date().toISOString(), req.params.id]
            );
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/customer-voice-test/reception/deliveries/:id', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            await vRun(`DELETE FROM reception_deliveries WHERE id = ?`, [req.params.id]);
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Contatos Úteis & Folha de Emergência da Recepção (Sr. Cidinho, Água, Impressoras, Energia, PABX)
    app.post('/api/customer-voice-test/reception/contacts', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const b = req.body || {};
            const name = String(b.name || '').trim();
            const phone = String(b.phone || '').trim();
            if (!name || !phone) return res.status(400).json({ error: 'Informe Nome e Telefone do contato.' });
            const nowIso = new Date().toISOString();
            if (b.id) {
                await vRun(
                    `UPDATE reception_contacts SET category = ?, name = ?, phone = ?, notes = ?, updated_at = ? WHERE id = ?`,
                    [String(b.category || 'MANUTENCAO_PREDIAL'), name, phone, String(b.notes || '').trim(), nowIso, b.id]
                );
            } else {
                await vRun(
                    `INSERT INTO reception_contacts (category, name, phone, notes, updated_at) VALUES (?, ?, ?, ?, ?)`,
                    [String(b.category || 'MANUTENCAO_PREDIAL'), name, phone, String(b.notes || '').trim(), nowIso]
                );
            }
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/customer-voice-test/reception/contacts/:id', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            await vRun(`DELETE FROM reception_contacts WHERE id = ?`, [req.params.id]);
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Admin-only: Zerar exemplos para iniciar operação real na Recepção (mantendo Contatos Úteis intactos!)
    app.post('/api/customer-voice-test/reception/clear-for-production', authenticateToken, async (req, res) => {
        try {
            if (!isSuperAdminUser(req.user)) {
                return res.status(403).json({ error: 'Apenas o Administrador pode zerar os exemplos para início de uso real.' });
            }
            const nowIso = new Date().toISOString();
            await vRun(`DELETE FROM reception_call_logs`);
            await vRun(`DELETE FROM reception_walkins`);
            await vRun(`DELETE FROM reception_deliveries`);
            await vRun(`DELETE FROM voice_tickets`);
            for (const key of ['initial_demo_seeded_v1', 'reception_desk_seeded_v1', 'reception_calls_seeded_v1', 'migrated_pabx_6_outcomes_v1']) {
                await vRun(
                    `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES (?, '1', ?)`,
                    [key, nowIso]
                );
            }
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/customer-voice-test/reset-demo', authenticateToken, async (req, res) => {
        try {
            if (!isSuperAdminUser(req.user)) {
                return res.status(403).json({ error: 'Apenas o Administrador pode restaurar ou limpar dados de demonstração.' });
            }
            const mode = (req.body && req.body.mode) || 'SEED_DEMO';
            await vRun(`DELETE FROM voice_tickets`);
            await vRun(`DELETE FROM reception_walkins`);
            await vRun(`DELETE FROM reception_deliveries`);
            await vRun(`DELETE FROM reception_call_logs`);
            if (mode !== 'CLEAR_ALL') {
                await seedVoiceDemoScenarios();
                await seedReceptionDeskDefaults();
                await seedReceptionCallLogsDefaults();
            }
            res.json({ success: true, mode });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Controle de Convidados do Piloto (Somente SuperAdmin / Gilson)
    app.put('/api/customer-voice-test/pilot-access', authenticateToken, async (req, res) => {
        try {
            if (!isSuperAdminUser(req.user)) {
                return res.status(403).json({ error: 'Apenas o Administrador pode alterar convidados do piloto.' });
            }
            const rawList = Array.isArray(req.body && req.body.guestUsers) ? req.body.guestUsers : [];
            const expanded = expandGuestAliases(rawList);
            pilotGuestUsers = new Set(expanded);
            await vRun(
                `INSERT OR REPLACE INTO voice_pilot_settings (setting_key, setting_val, updated_at) VALUES ('pilot_guest_users', ?, ?)`,
                [JSON.stringify(expanded), new Date().toISOString()]
            );
            res.json({ success: true, guestUsers: [...pilotGuestUsers] });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Simulador / Porta Oficial Plug & Play p/ Webhook Futuro do TecfagChat (Tarcísio)
    app.post('/api/customer-voice-test/webhook/tecfagchat-simulate', authenticateToken, requireVoicePilotAccess, async (req, res) => {
        try {
            const p = req.body || {};
            const now = new Date();
            const nowIso = now.toISOString();
            const code = await generateNextVoiceCode();

            const operatorEmail = String((p.operator && p.operator.email) || 'vendas14@tecfag.com.br').toLowerCase().trim();
            const matchedSeller = OFFICIAL_SELLERS.find((s) => s.email.toLowerCase() === operatorEmail) || OFFICIAL_SELLERS[0];
            const clientName = String((p.account && p.account.name) || (p.contact && p.contact.name) || 'CLIENTE VIA TECFAGCHAT').trim();
            const clientCnpj = String((p.account && p.account.cnpj) || '').trim();
            const clientPhone = String((p.contact && p.contact.phone) || '').trim();
            const msgText = String((p.message && p.message.text) || 'Cliente enviou solicitação pós-venda no WhatsApp do TecfagChat.').trim();
            const topicCode = String(p.request_topic || 'PECA_REPOSICAO');
            const topicObj = REQUEST_TOPICS.find((t) => t.code === topicCode) || REQUEST_TOPICS[0];
            const deptObj = DEPARTMENTS.find((d) => d.code === topicObj.defaultDept) || DEPARTMENTS[0];

            const timeline = [{
                at: nowIso,
                type: 'WEBHOOK_TECFAGCHAT',
                actor: 'Webhook TecfagChat (Simulação Plug & Play)',
                role: 'Integração CRM/WhatsApp',
                text: `🔗 Card recebido automaticamente via contrato de integração TecfagChat (conversa ${p.conversationId || 'conv_tecfag_01'}) vinculado à carteira de ${matchedSeller.name}.`
            }];

            const ins = await vRun(
                `INSERT INTO voice_tickets (
                    ticket_code, stage, is_resolved, entry_channel, call_outcome,
                    client_name, client_cnpj, client_cnpj_clean, client_contact_name, client_phone, client_whatsapp_e164,
                    seller_name, seller_email, request_topic, target_department, urgency,
                    machine_sku, machine_name, customer_question, department_owner_name,
                    sla_due_at, next_followup_at,
                    tecfagchat_tenant_id, tecfagchat_deal_id, tecfagchat_conversation_id, tecfagchat_contact_id, tecfagchat_account_id, tecfagchat_operator_id,
                    timeline_json, created_at, updated_at
                ) VALUES (?, 1, 0, 'WEBHOOK_TECFAGCHAT', 'DIRECT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'URGENTE', ?, ?, ?, ?, ?, ?, 'tecfag', ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    code, clientName, clientCnpj, cleanDigits(clientCnpj),
                    String((p.contact && p.contact.name) || ''), clientPhone, normalizePhoneE164(clientPhone),
                    matchedSeller.name, matchedSeller.email, topicObj.code, deptObj.code,
                    String(p.machine_sku || ''), String(p.machine_name || ''),
                    msgText, deptObj.leader,
                    addHoursIso(now, 4), addHoursIso(now, 48),
                    String(p.dealId || 'deal_tc_9981'),
                    String(p.conversationId || 'conv_tc_4412'),
                    String((p.contact && p.contact.id) || 'cnt_tc_01'),
                    String((p.account && p.account.id) || 'acc_tc_01'),
                    String((p.operator && p.operator.id) || 'op_tc_14'),
                    JSON.stringify(timeline), nowIso, nowIso
                ]
            );

            const created = await vGet(`SELECT * FROM voice_tickets WHERE id = ?`, [ins.lastID]);
            res.json({ success: true, ticket: hydrateTicketRow(created) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
};
