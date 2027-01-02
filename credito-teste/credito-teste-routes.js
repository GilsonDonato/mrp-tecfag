const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const multer = require('multer');

/**
 * Módulo Piloto Isolado (EM TESTE — 100% Exclusivo Gilson por padrão):
 * "APROVAÇÃO DE CRÉDITO, ALÇADA & BALCÃO RÁPIDO INTERNO"
 * Rotas: /credito-alcada + /api/credit-approval-test/*
 * - Banco SQLite próprio isolado: tecfag_credito_teste.db (< 0.2 MB, Modo WAL, zero impacto no MRP em produção)
 * - Varredura Automática Somente-Leitura (Read-Only) no MRP Principal (Projetos/Importações), Peças (SOL-PEC) e Checklist
 *   sempre que um cliente é consultado ou avaliado, revelando exposição financeira oculta antes de aprovar crédito!
 * - Alçada em 2 níveis (Triagem Financeiro c/ Serasa -> Alçada Executiva Gilson em 1 clique) + Trava de Faturamento p/ Fernanda
 * - Balcão Rápido Interno (4 botões diretos: Cotação de Frete, Link de Pagamento, Coleta Reversa e Cadastro/Cubagem Next)
 *   com conclusão imediata na resposta do setor (elimina os 91,5% de chamados travados em "Aguardando Solicitante" no Next BP)
 */
module.exports = function registerCreditApprovalTestModule({
    app,
    mrpDb,
    authenticateToken,
    DB_DIR
}) {
    const CREDIT_DB_PATH = path.join(DB_DIR, 'tecfag_credito_teste.db');
    const CREDIT_ATTACH_DIR = path.join(DB_DIR, 'credito_teste_anexos');
    const PARTS_DB_PATH = process.env.PARTS_DATABASE_PATH || path.join(DB_DIR, 'tecfag_pecas.db');
    const CHECKLIST_DB_PATH = path.join(DB_DIR, 'tecfag_checklist_teste.db');
    const HTML_PATH = path.join(__dirname, 'credito-teste.html');

    [DB_DIR, CREDIT_ATTACH_DIR].forEach((dir) => {
        if (!fs.existsSync(dir)) {
            try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
        }
    });

    const upload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 5 * 1024 * 1024 } // máx 5MB (prints já sobem comprimidos p/ ~120KB pelo navegador)
    });

    const creditDb = new sqlite3.Database(CREDIT_DB_PATH, (err) => {
        if (err) {
            console.error('[CREDITO TESTE DB] Erro ao abrir banco isolado:', err.message);
        } else {
            console.log('[CREDITO TESTE DB] Conectado ao banco piloto isolado:', CREDIT_DB_PATH);
            initCreditDatabase();
        }
    });

    const cRun = (sql, params = []) => new Promise((resolve, reject) => {
        creditDb.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
    const cGet = (sql, params = []) => new Promise((resolve, reject) => {
        creditDb.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
    });
    const cAll = (sql, params = []) => new Promise((resolve, reject) => {
        creditDb.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });

    // Helpers 100% SOMENTE-LEITURA nos bancos existentes (zero escrita fora do banco de teste!)
    const mrpReadAll = (sql, params = []) => new Promise((resolve) => {
        if (!mrpDb) return resolve([]);
        mrpDb.all(sql, params, (err, rows) => resolve(err ? [] : (rows || [])));
    });

    function externalSqliteReadAll(dbFilePath, sql, params = []) {
        return new Promise((resolve) => {
            if (!fs.existsSync(dbFilePath)) return resolve([]);
            const ro = new sqlite3.Database(dbFilePath, sqlite3.OPEN_READONLY, (openErr) => {
                if (openErr) return resolve([]);
                ro.all(sql, params, (qErr, rows) => {
                    ro.close(() => {});
                    resolve(qErr ? [] : (rows || []));
                });
            });
        });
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

    function normalizeStem(str) {
        return String(str || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toUpperCase()
            .replace(/\b(LTDA|EPP|ME|EIRELI|SA|S\/A|INDUSTRIA|COMERCIO|DE|DO|DA|DOS|DAS|E)\b/g, ' ')
            .replace(/[^A-Z0-9]+/g, ' ')
            .trim();
    }

    // Exclusivo para o Gilson por padrão! Outros usuários só veem se o Gilson convidar explicitamente.
    let pilotGuestUsers = new Set();

    function isGilsonDirector(user) {
        if (!user) return false;
        const u = String(user.username || '').toLowerCase().trim();
        return u === 'admin' || u === 'gilson' || u === 'gilson@tecfag.com.br';
    }

    function canAccessCreditPilot(user) {
        if (!user) return false;
        if (isGilsonDirector(user)) return true;
        const u = String(user.username || '').toLowerCase().trim();
        return pilotGuestUsers.has(u);
    }

    function requireCreditPilotAccess(req, res, next) {
        if (!canAccessCreditPilot(req.user)) {
            return res.status(403).json({
                error: 'Módulo em Teste Restrito ("Aprovação de Crédito & Alçada"): visível atualmente apenas para o Gilson (Diretoria).'
            });
        }
        next();
    }

    const OFFICIAL_SELLERS = [
        'Adriano Ordonho',
        'Beatriz Ribeiro',
        'Déborah Rayane',
        'Denis Menezes',
        'Denise Gomes',
        'Diana Vieira',
        'Evelyn Silveira',
        'Guilherme Bertola',
        'Jhordan Rueda',
        'Keicy Cardoso',
        'Lucas Rosenvaldo',
        'Lucimara (Apoio Comercial)',
        'Marcelo Nardeli',
        'Melissa Gomes',
        'Pamela Titato',
        'Rafaela Soares (Back Office)',
        'Victor Goes',
        'Vinícius Vidotti (Gerente Comercial)'
    ];

    const QUICK_REQUEST_TYPES = [
        { code: 'COTACAO_FRETE', label: '🚚 Cotação de Frete', sector: 'Logística / Expedição (Márcio / SDR)', placeholder: 'Informe Cidade/UF destino, Máquina/Volumes e se precisa caminhão munck/plataforma...' },
        { code: 'LINK_PAGAMENTO', label: '🔗 Link de Pagamento / Cartão', sector: 'Financeiro (Jeisa / Fernanda)', placeholder: 'Informe Cliente, Valor (R$), qtd de parcelas no cartão e nº da proposta/pedido...' },
        { code: 'COLETA_REVERSA', label: '📦 Coleta Reversa / Endereçador', sector: 'Logística & Apoio Fin. (Jéssica Pimentel / Márcio)', placeholder: 'Informe Cliente, peça/volume a coletar, endereço/contato e motivo (Garantia/Troca)...' },
        { code: 'CADASTRO_CUBAGEM_NEXT', label: '🏷️ Cadastro / Cubagem no Next', sector: 'Estoque & TI (Márcio / Rafael Bomfim)', placeholder: 'Informe SKU/Modelo, dimensões/peso (cubagem), NCM sugerido ou ajuste de tabela...' }
    ];

    async function initCreditDatabase() {
        try {
            await cRun('PRAGMA journal_mode = WAL');
            await cRun(`
                CREATE TABLE IF NOT EXISTS credit_pilot_settings (
                    setting_key TEXT PRIMARY KEY,
                    setting_val TEXT,
                    updated_at TEXT
                )
            `);

            await cRun(`
                CREATE TABLE IF NOT EXISTS credit_requests (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    request_code TEXT UNIQUE NOT NULL,
                    stage INTEGER NOT NULL DEFAULT 1,
                    is_urgent_closing INTEGER NOT NULL DEFAULT 0,
                    client_name TEXT NOT NULL,
                    client_cnpj TEXT DEFAULT '',
                    client_cnpj_clean TEXT DEFAULT '',
                    client_city_uf TEXT DEFAULT '',
                    seller_name TEXT NOT NULL,
                    requester_username TEXT DEFAULT '',
                    sale_type TEXT NOT NULL DEFAULT 'MAQUINA_PRONTA',
                    equipment_summary TEXT NOT NULL DEFAULT '',
                    total_value REAL NOT NULL DEFAULT 0,
                    requested_downpayment_pct REAL NOT NULL DEFAULT 0,
                    requested_installments INTEGER NOT NULL DEFAULT 1,
                    requested_terms_desc TEXT NOT NULL DEFAULT '',
                    commercial_notes TEXT DEFAULT '',
                    fin_analyst_name TEXT DEFAULT '',
                    fin_serasa_status TEXT DEFAULT 'PENDENTE',
                    fin_erp_history_status TEXT DEFAULT '',
                    fin_opinion_notes TEXT DEFAULT '',
                    serasa_attachment_file TEXT DEFAULT '',
                    serasa_attachment_name TEXT DEFAULT '',
                    decision_status TEXT NOT NULL DEFAULT 'PENDING',
                    approved_by TEXT DEFAULT '',
                    approved_at TEXT DEFAULT '',
                    valid_until TEXT DEFAULT '',
                    approved_downpayment_pct REAL DEFAULT 0,
                    approved_installments INTEGER DEFAULT 0,
                    approved_condition_text TEXT DEFAULT '',
                    timeline_json TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
            `);

            await cRun(`
                CREATE TABLE IF NOT EXISTS internal_quick_requests (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    req_code TEXT UNIQUE NOT NULL,
                    quick_type TEXT NOT NULL DEFAULT 'COTACAO_FRETE',
                    status TEXT NOT NULL DEFAULT 'OPEN',
                    client_or_item TEXT NOT NULL,
                    client_cnpj TEXT DEFAULT '',
                    requester_name TEXT NOT NULL,
                    target_sector_label TEXT NOT NULL,
                    request_details TEXT NOT NULL,
                    response_solution TEXT DEFAULT '',
                    responder_name TEXT DEFAULT '',
                    created_at TEXT NOT NULL,
                    resolved_at TEXT DEFAULT ''
                )
            `);

            const guestRow = await cGet(`SELECT setting_val FROM credit_pilot_settings WHERE setting_key = 'pilot_guest_users'`);
            if (guestRow && guestRow.setting_val) {
                try {
                    const arr = JSON.parse(guestRow.setting_val);
                    if (Array.isArray(arr)) {
                        pilotGuestUsers = new Set(arr.map((x) => String(x || '').toLowerCase().trim()).filter(Boolean));
                    }
                } catch (e) {}
            }

            const seeded = await cGet(`SELECT setting_val FROM credit_pilot_settings WHERE setting_key = 'initial_demo_seeded_v1'`);
            const cntRow = await cGet(`SELECT COUNT(*) as cnt FROM credit_requests`);
            if (!seeded && (!cntRow || cntRow.cnt === 0)) {
                await seedCreditDemoData();
                await cRun(
                    `INSERT OR REPLACE INTO credit_pilot_settings (setting_key, setting_val, updated_at) VALUES ('initial_demo_seeded_v1', '1', ?)`,
                    [new Date().toISOString()]
                );
            }
        } catch (err) {
            console.error('[CREDITO TESTE DB] Falha ao inicializar:', err.message);
        }
    }

    // =========================================================================
    // RADAR AUTOMÁTICO DE EXPOSIÇÃO NO MRP (Projetos, Importações, Peças e Checklists)
    // =========================================================================
    const PROJECT_STAGE_LABELS = {
        '1': '1. Viabilidade Técnica',
        '2': '2. Pedido Fechado',
        '3': '3. Em Fabricação na Origem',
        '4': '4. Embarque / Trânsito Marítimo',
        '5': '5. Nacionalização / EADI',
        '6': '6. Preparação Interna / FAT',
        '7': '7. Entrega & Start-up'
    };

    async function scanClientOpenMrpExposure(clientName, rawCnpj) {
        const cleanCnpj = cleanDigits(rawCnpj);
        const stem = normalizeStem(clientName);
        const firstTokens = stem.split(/\s+/).filter((t) => t.length >= 3).slice(0, 2);
        const tokenQuery = firstTokens.join(' ');

        const projectsFound = [];
        const importsFound = [];
        const partsFound = [];
        const checklistsFound = [];

        if (!cleanCnpj && tokenQuery.length < 3) {
            return {
                hasOpenExposure: false,
                totalOpenCards: 0,
                projects: [],
                imports: [],
                parts: [],
                checklists: []
            };
        }

        // 1) Kanban de Projetos no MRP Principal (projects: code, client, cnpj, fase 1..7)
        const prjConds = [];
        const prjParams = [];
        if (cleanCnpj.length >= 8) {
            prjConds.push(`REPLACE(REPLACE(REPLACE(COALESCE(cnpj,''),'.',''),'/',''),'-','') LIKE ?`);
            prjParams.push(`%${cleanCnpj}%`);
        }
        if (tokenQuery.length >= 3) {
            prjConds.push(`UPPER(COALESCE(client,'')) LIKE UPPER(?)`);
            prjParams.push(`%${firstTokens[0]}%`);
        }

        if (prjConds.length) {
            const rows = await mrpReadAll(
                `SELECT code, project_name, sku, client, cnpj, fase, import_stage, crm_value, motivoPerda
                 FROM projects
                 WHERE (${prjConds.join(' OR ')})
                 ORDER BY lastUpdate DESC LIMIT 15`,
                prjParams
            );
            rows.forEach((p) => {
                const faseNum = parseInt(p.fase, 10) || 0;
                if (faseNum >= 8 || (p.motivoPerda && String(p.motivoPerda).trim())) return;
                const pCnpj = cleanDigits(p.cnpj);
                const pStem = normalizeStem(p.client);
                const cnpjMatch = cleanCnpj.length >= 8 && pCnpj && pCnpj.includes(cleanCnpj);
                const nameMatch = tokenQuery.length >= 3 && firstTokens.every((tk) => pStem.includes(tk));
                if (!cnpjMatch && !nameMatch) return;
                const stKey = String(faseNum || p.fase || '').trim();
                const impTag = p.import_stage ? ` • Importação: ${p.import_stage}` : '';
                projectsFound.push({
                    code: p.code || 'PRJ',
                    machine_or_title: p.project_name || p.sku || 'Projeto / Máquina sob Encomenda',
                    client: p.client,
                    stage_label: (PROJECT_STAGE_LABELS[stKey] || `Fase ${stKey}`) + impTag
                });
            });
        }

        // 2) Pedidos de Importação / Embarques vinculados ao cliente (stock_orders no MRP Principal)
        if (tokenQuery.length >= 3) {
            const ordRows = await mrpReadAll(
                `SELECT id, po_number, stage, project_code, client_name, notes, actual_arrival_date
                 FROM stock_orders
                 WHERE (UPPER(COALESCE(client_name,'')) LIKE UPPER(?) OR UPPER(COALESCE(notes,'')) LIKE UPPER(?))
                 ORDER BY id DESC LIMIT 12`,
                [`%${firstTokens[0]}%`, `%${firstTokens[0]}%`]
            );
            ordRows.forEach((o) => {
                const stUp = String(o.stage || '').toUpperCase();
                if (o.actual_arrival_date || stUp.includes('ENTREGUE') || stUp.includes('CONCLUID') || stUp.includes('FINALIZ') || stUp.includes('CANCEL') || stUp === 'NACIONALIZADO') return;
                const targetStr = normalizeStem(`${o.client_name || ''} ${o.notes || ''}`);
                if (!firstTokens.every((tk) => targetStr.includes(tk))) return;
                importsFound.push({
                    po_number: o.po_number || `IMP-${o.id}`,
                    status_label: o.stage || 'Em importação / trânsito',
                    order_type: o.project_code || 'IMPORTAÇÃO'
                });
            });
        }

        // 3) Peças Sob Encomenda (parts_requests em tecfag_pecas.db)
        const partConds = [];
        const partParams = [];
        if (cleanCnpj.length >= 8) {
            partConds.push(`REPLACE(REPLACE(REPLACE(COALESCE(client_cnpj,''),'.',''),'/',''),'-','') LIKE ?`);
            partParams.push(`%${cleanCnpj}%`);
        }
        if (tokenQuery.length >= 3) {
            partConds.push(`UPPER(COALESCE(client_name,'')) LIKE UPPER(?)`);
            partParams.push(`%${firstTokens[0]}%`);
        }
        if (partConds.length) {
            const pRows = await externalSqliteReadAll(
                PARTS_DB_PATH,
                `SELECT id, req_code, client_name, client_cnpj, machine_name, machine_sku, stage, delivered_at, lost_reason
                 FROM parts_requests
                 WHERE (${partConds.join(' OR ')})
                 ORDER BY id DESC LIMIT 10`,
                partParams
            );
            pRows.forEach((pr) => {
                if (pr.delivered_at || (pr.lost_reason && String(pr.lost_reason).trim()) || Number(pr.stage) >= 7) return;
                const prCnpj = cleanDigits(pr.client_cnpj);
                const prStem = normalizeStem(pr.client_name);
                const cnpjMatch = cleanCnpj.length >= 8 && prCnpj && prCnpj.includes(cleanCnpj);
                const nameMatch = tokenQuery.length >= 3 && firstTokens.every((tk) => prStem.includes(tk));
                if (!cnpjMatch && !nameMatch) return;
                partsFound.push({
                    code: pr.req_code || `SOL-PEC-${pr.id}`,
                    machine: pr.machine_name || pr.machine_sku || 'Peças de reposição',
                    stage_label: `Etapa ${pr.stage || 1} em aberto`
                });
            });
        }

        // 4) Checklist de Liberação de Pedidos em aberto
        if (partConds.length) {
            const chkRows = await externalSqliteReadAll(
                CHECKLIST_DB_PATH,
                `SELECT id, order_code, client_name, client_cnpj, machine_name, stage, is_archived
                 FROM order_checklists
                 WHERE (${partConds.join(' OR ')})
                 ORDER BY id DESC LIMIT 6`,
                partParams
            );
            chkRows.forEach((ck) => {
                if (Number(ck.is_archived) === 1) return;
                const ckCnpj = cleanDigits(ck.client_cnpj);
                const ckStem = normalizeStem(ck.client_name);
                const cnpjMatch = cleanCnpj.length >= 8 && ckCnpj && ckCnpj.includes(cleanCnpj);
                const nameMatch = tokenQuery.length >= 3 && firstTokens.every((tk) => ckStem.includes(tk));
                if (!cnpjMatch && !nameMatch) return;
                checklistsFound.push({
                    code: ck.order_code || `PED-${ck.id}`,
                    machine: ck.machine_name || 'Máquina',
                    stage_label: `Etapa ${ck.stage || 1} de Liberação`
                });
            });
        }

        const totalOpenCards = projectsFound.length + importsFound.length + partsFound.length + checklistsFound.length;
        return {
            hasOpenExposure: totalOpenCards > 0,
            totalOpenCards,
            projects: projectsFound,
            imports: importsFound,
            parts: partsFound,
            checklists: checklistsFound
        };
    }

    async function seedCreditDemoData() {
        const now = new Date();
        const isoNow = now.toISOString();
        const isoAgo2h = new Date(now.getTime() - 2 * 3600 * 1000).toISOString();
        const isoAgo5h = new Date(now.getTime() - 5 * 3600 * 1000).toISOString();
        const valid30d = new Date(now.getTime() + 30 * 86400 * 1000).toISOString().slice(0, 10);

        // Pega 1 cliente real com projeto ativo (fase 1..7) no MRP para demonstrar o Radar MRP ao vivo!
        let realClientName = 'SHEEP INDUSTRIA E COMERCIO DE PRODUTOS AGROPECUARIOS LTDA';
        let realClientCnpj = '82.676.420/0001-57';
        let realSeller = 'Pamela Titato';
        const livePrj = await mrpReadAll(`SELECT client, cnpj, sku FROM projects WHERE CAST(COALESCE(fase, 0) AS INTEGER) BETWEEN 1 AND 7 AND TRIM(COALESCE(motivoPerda,'')) = '' AND TRIM(COALESCE(client,'')) <> '' ORDER BY lastUpdate DESC LIMIT 1`);
        if (livePrj && livePrj.length && livePrj[0].client) {
            realClientName = livePrj[0].client;
            if (livePrj[0].cnpj) realClientCnpj = formatCnpjCpf(livePrj[0].cnpj);
        }

        // Card 1 — Na Alçada do Gilson (Etapa 2) com exposição aberta detectada no MRP!
        await cRun(
            `INSERT INTO credit_requests (
                request_code, stage, is_urgent_closing,
                client_name, client_cnpj, client_cnpj_clean, client_city_uf,
                seller_name, requester_username, sale_type, equipment_summary,
                total_value, requested_downpayment_pct, requested_installments, requested_terms_desc, commercial_notes,
                fin_analyst_name, fin_serasa_status, fin_erp_history_status, fin_opinion_notes,
                decision_status, timeline_json, created_at, updated_at
            ) VALUES (?, 2, 1, ?, ?, ?, 'SP', ?, 'vendas8@tecfag.com.br', 'MAQUINA_PRONTA', ?, 96000, 15, 6, ?, ?, 'Rodolfo Benedett', 'LIMPO', 'Cliente recorrente • 0 títulos vencidos no NextOne', ?, 'PENDING_DIRECTOR', ?, ?, ?)`,
            [
                'CRD-TESTE-001',
                realClientName,
                realClientCnpj,
                cleanDigits(realClientCnpj),
                realSeller,
                'Envasadora Automática + Esteira Alimentadora Inox',
                '15% de entrada (R$ 14.400) + 6x Boleto 30/60/90/120/150/180 dias',
                'Cliente na linha querendo aproveitar frete consolidado desta semana.',
                'Serasa sem apontamentos, porém o Radar do MRP acusou que este cliente já possui projeto/operação em andamento conosco. Subindo para alçada do Gilson avaliar exposição acumulada e percentual de entrada.',
                JSON.stringify([
                    { at: isoAgo2h, by: realSeller, text: 'Solicitação aberta pelo Comercial (🔥 Cliente fechando agora).' },
                    { at: isoNow, by: 'Rodolfo Benedett (Financeiro)', text: 'Serasa conferido + alerta de exposição aberta no MRP → enviado para Alçada do Gilson.' }
                ]),
                isoAgo2h,
                isoNow
            ]
        );

        // Card 2 — Na fila de Triagem do Financeiro (Etapa 1)
        await cRun(
            `INSERT INTO credit_requests (
                request_code, stage, is_urgent_closing,
                client_name, client_cnpj, client_cnpj_clean, client_city_uf,
                seller_name, requester_username, sale_type, equipment_summary,
                total_value, requested_downpayment_pct, requested_installments, requested_terms_desc, commercial_notes,
                fin_serasa_status, decision_status, timeline_json, created_at, updated_at
            ) VALUES ('CRD-TESTE-002', 1, 0, 'LATICÍNIOS VALE VERDE LTDA', '18.234.991/0001-40', '18234991000140', 'Pouso Alegre / MG', 'Beatriz Ribeiro', 'vendas7@tecfag.com.br', 'MAQUINA_PRONTA', 'Seladora Contínua FRD-1000 Inox + Datador MY-380', 28400, 30, 4, '30% de entrada (R$ 8.520) + 4x Boleto 30/60/90/120 dias', 'Segunda máquina da linha de queijo ralado.', 'PENDENTE', 'PENDING', ?, ?, ?)`,
            [
                JSON.stringify([{ at: isoNow, by: 'Beatriz Ribeiro', text: 'Solicitação enviada para triagem Serasa / Financeiro.' }]),
                isoNow,
                isoNow
            ]
        );

        // Card 3 — Já decidido pelo Gilson com Condição Especial (Etapa 3 — demonstra Trava da Fernanda no Faturamento!)
        await cRun(
            `INSERT INTO credit_requests (
                request_code, stage, is_urgent_closing,
                client_name, client_cnpj, client_cnpj_clean, client_city_uf,
                seller_name, requester_username, sale_type, equipment_summary,
                total_value, requested_downpayment_pct, requested_installments, requested_terms_desc, commercial_notes,
                fin_analyst_name, fin_serasa_status, fin_erp_history_status, fin_opinion_notes,
                decision_status, approved_by, approved_at, valid_until,
                approved_downpayment_pct, approved_installments, approved_condition_text,
                timeline_json, created_at, updated_at
            ) VALUES ('CRD-TESTE-003', 3, 0, 'EMPÓRIO DAS PIMENTAS INDÚSTRIA LTDA', '31.709.442/0001-85', '31709442000185', 'Ribeirão Preto / SP', 'Diana Vieira', 'vendas14@tecfag.com.br', 'MAQUINA_PRONTA', 'Envasadora Semiautomática Pastosos DGF-500', 42000, 10, 6, '10% entrada + 6x Boleto', 'Cliente pediu entrada menor.', 'Fernanda Cristina', 'APONTAMENTO_LEVE', '1ª compra na Tecfag • CNPJ 6 anos', '1 apontamento telefonia R$ 340. Entrada de 10% está abaixo da política p/ 1ª compra.', 'APPROVED_WITH_CONDITION', 'Gilson Donato', ?, ?, 35, 4, 'Aprovado somente com entrada mínima de 35% (R$ 14.700) + saldo em no máximo 4x boleto.', ?, ?, ?)`,
            [
                isoNow,
                valid30d,
                JSON.stringify([
                    { at: isoAgo5h, by: 'Diana Vieira', text: 'Solicitou 10% entrada + 6x boleto.' },
                    { at: isoAgo2h, by: 'Fernanda Cristina (Financeiro)', text: '1ª compra com entrada de 10% → encaminhado para Alçada do Gilson.' },
                    { at: isoNow, by: 'Gilson Donato (Diretoria)', text: '⚠️ Aprovado com Condição: Entrada mínima de 35% + máximo 4x boleto (trava ativa p/ Faturamento).' }
                ]),
                isoAgo5h,
                isoNow
            ]
        );

        // Exemplos enxutos do Balcão Rápido Interno (substitui os chamados curtos do Next BP)
        await cRun(
            `INSERT INTO internal_quick_requests (
                req_code, quick_type, status, client_or_item, client_cnpj,
                requester_name, target_sector_label, request_details,
                response_solution, responder_name, created_at, resolved_at
            ) VALUES
            ('BAL-TESTE-001', 'COTACAO_FRETE', 'OPEN', 'CAFÉ SERRA NEGRA TORREFAÇÃO LTDA', '44.812.330/0001-09', 'Victor Goes', 'Logística / Expedição (Márcio / SDR)', 'Cotar frete CIF p/ Serra Negra-SP — 1x Empacotadeira Vertical (420 kg, 1,40 x 1,10 x 2,10m).', '', '', ?, ''),
            ('BAL-TESTE-002', 'LINK_PAGAMENTO', 'DONE', 'GRÁFICA RÁPIDA BAURU LTDA', '22.118.904/0001-50', 'Guilherme Bertola', 'Financeiro (Jeisa / Fernanda)', 'Gerar link cartão em 3x p/ Pedido de Peças R$ 1.890,00.', 'Link Cielo gerado e conferido (3x sem juros): enviado pronto p/ envio ao cliente.', 'Jeisa Ventura', ?, ?)`,
            [isoNow, isoAgo2h, isoNow]
        );
    }

    // =========================================================================
    // ROTAS DE PÁGINA & RESUMO PARA O MENU LATERAL DO MRP
    // =========================================================================
    app.get(['/credito-alcada', '/aprovacao-credito'], (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.sendFile(HTML_PATH);
    });

    app.get('/api/credit-approval-test/badge-summary', authenticateToken, async (req, res) => {
        try {
            const allowed = canAccessCreditPilot(req.user);
            if (!allowed) return res.json({ allowed: false, active_count: 0, director_pending_count: 0 });

            const rows = await cAll(`SELECT stage, decision_status FROM credit_requests WHERE stage IN (1, 2)`);
            const qRows = await cAll(`SELECT id FROM internal_quick_requests WHERE status = 'OPEN'`);
            const directorPending = rows.filter((r) => Number(r.stage) === 2).length;
            res.json({
                allowed: true,
                active_count: rows.length + qRows.length,
                director_pending_count: directorPending
            });
        } catch (err) {
            res.json({ allowed: false, active_count: 0, director_pending_count: 0 });
        }
    });

    // Busca rápida de Clientes ERP (48 mil clientes + projetos MRP) já trazendo o Radar de Exposição MRP!
    app.get('/api/credit-approval-test/clients-search', authenticateToken, requireCreditPilotAccess, async (req, res) => {
        try {
            const rawQ = String(req.query.q || '').trim();
            if (rawQ.length < 2) return res.json({ items: [] });

            const termLike = `%${rawQ}%`;
            const digitsQ = cleanDigits(rawQ);
            const digitsLike = digitsQ.length >= 3 ? `%${digitsQ}%` : null;

            const merged = new Map();
            const addCandidate = (it) => {
                const name = String(it.client_name || '').trim();
                const cnpj = formatCnpjCpf(it.cnpj);
                if (!name) return;
                const key = cleanDigits(cnpj) || normalizeStem(name);
                if (!merged.has(key)) {
                    merged.set(key, {
                        client_name: name,
                        cnpj,
                        city_uf: String(it.city_uf || '').trim(),
                        source_badge: it.source_badge || 'ERP NextOne'
                    });
                }
            };

            const prjRows = await mrpReadAll(
                `SELECT client, cnpj FROM projects
                 WHERE (UPPER(client) LIKE UPPER(?) OR cnpj LIKE ? ${digitsLike ? "OR REPLACE(REPLACE(REPLACE(COALESCE(cnpj,''),'.',''),'/',''),'-','') LIKE ?" : ''})
                 ORDER BY id DESC LIMIT 8`,
                digitsLike ? [termLike, termLike, digitsLike] : [termLike, termLike]
            );
            prjRows.forEach((p) => addCandidate({ client_name: p.client, cnpj: p.cnpj, source_badge: 'Cliente c/ Projeto MRP' }));

            const erpRows = await mrpReadAll(
                `SELECT razao, fantasia, cnpj, cidade, uf, tipo_bloqueio FROM erp_clients
                 WHERE (UPPER(COALESCE(razao,'')) LIKE UPPER(?) OR UPPER(COALESCE(fantasia,'')) LIKE UPPER(?) ${digitsLike ? "OR REPLACE(REPLACE(REPLACE(COALESCE(cnpj,''),'.',''),'/',''),'-','') LIKE ?" : ''})
                 LIMIT 14`,
                digitsLike ? [termLike, termLike, digitsLike] : [termLike, termLike]
            );
            erpRows.forEach((e) => addCandidate({
                client_name: e.razao || e.fantasia,
                cnpj: e.cnpj,
                city_uf: [e.cidade, e.uf].filter(Boolean).join('/'),
                source_badge: e.tipo_bloqueio ? `⚠️ Bloqueio ERP: ${e.tipo_bloqueio}` : 'Cadastro ERP'
            }));

            res.json({ items: [...merged.values()].slice(0, 12) });
        } catch (err) {
            res.json({ items: [] });
        }
    });

    // Endpoint ao vivo do Radar MRP quando a vendedora seleciona ou digita um cliente
    app.get('/api/credit-approval-test/mrp-exposure', authenticateToken, requireCreditPilotAccess, async (req, res) => {
        try {
            const clientName = String(req.query.client_name || '').trim();
            const cnpj = String(req.query.cnpj || '').trim();
            const exposure = await scanClientOpenMrpExposure(clientName, cnpj);
            res.json(exposure);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Consulta de Selo de Alçada p/ integração futura com a Etapa 3 (Fernanda) do Checklist de Pedidos
    app.get('/api/credit-approval-test/by-client', authenticateToken, requireCreditPilotAccess, async (req, res) => {
        try {
            const cleanCnpj = cleanDigits(req.query.cnpj || '');
            const clientName = String(req.query.client_name || '').trim();
            let row = null;
            if (cleanCnpj.length >= 8) {
                row = await cGet(
                    `SELECT * FROM credit_requests WHERE client_cnpj_clean = ? AND stage = 3 ORDER BY id DESC LIMIT 1`,
                    [cleanCnpj]
                );
            }
            if (!row && clientName.length >= 3) {
                row = await cGet(
                    `SELECT * FROM credit_requests WHERE UPPER(client_name) = UPPER(?) AND stage = 3 ORDER BY id DESC LIMIT 1`,
                    [clientName]
                );
            }
            res.json({ approval: row || null });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Bootstrap completo da página
    app.get('/api/credit-approval-test/bootstrap', authenticateToken, requireCreditPilotAccess, async (req, res) => {
        try {
            const rawCards = await cAll(`SELECT * FROM credit_requests ORDER BY is_urgent_closing DESC, id DESC LIMIT 150`);
            const enrichedCards = [];
            for (const c of rawCards) {
                const liveExposure = await scanClientOpenMrpExposure(c.client_name, c.client_cnpj);
                let timeline = [];
                try { timeline = JSON.parse(c.timeline_json || '[]'); } catch (e) {}
                enrichedCards.push(Object.assign({}, c, {
                    timeline,
                    mrp_exposure: liveExposure
                }));
            }

            const quickRequests = await cAll(`SELECT * FROM internal_quick_requests ORDER BY CASE WHEN status = 'OPEN' THEN 0 ELSE 1 END ASC, id DESC LIMIT 100`);

            res.json({
                user: {
                    username: req.user.username,
                    role: req.user.role,
                    isDirector: isGilsonDirector(req.user)
                },
                sellers: OFFICIAL_SELLERS,
                quickTypes: QUICK_REQUEST_TYPES,
                guestUsers: [...pilotGuestUsers],
                creditRequests: enrichedCards,
                quickRequests
            });
        } catch (err) {
            res.status(500).json({ error: 'Falha ao carregar módulo de Crédito: ' + err.message });
        }
    });

    // 1) Abertura de nova solicitação de avaliação de crédito (15s)
    app.post('/api/credit-approval-test/requests', authenticateToken, requireCreditPilotAccess, async (req, res) => {
        try {
            const b = req.body || {};
            const client_name = String(b.client_name || '').trim();
            if (!client_name) return res.status(400).json({ error: 'Informe o nome do Cliente / Empresa.' });

            const total_value = parseFloat(String(b.total_value || '0').replace(',', '.')) || 0;
            if (total_value <= 0) return res.status(400).json({ error: 'Informe o valor total estimado da venda (R$).' });

            const client_cnpj = formatCnpjCpf(b.client_cnpj || '');
            const seller_name = String(b.seller_name || 'Consultora Comercial').trim();
            const equipment_summary = String(b.equipment_summary || 'Equipamento / Pedido').trim();
            const downPct = Math.max(0, Math.min(100, parseFloat(b.requested_downpayment_pct || '0') || 0));
            const installments = Math.max(1, Math.min(60, parseInt(b.requested_installments || '1', 10) || 1));
            const customTerms = String(b.requested_terms_desc || '').trim();
            const downVal = (total_value * downPct) / 100;
            const requested_terms_desc = customTerms || (downPct > 0
                ? `${downPct}% de entrada (R$ ${downVal.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}) + ${installments}x Boleto`
                : `Sem entrada • ${installments}x Boleto`);
            const is_urgent_closing = b.is_urgent_closing ? 1 : 0;
            const sale_type = String(b.sale_type || 'MAQUINA_PRONTA').trim();
            const commercial_notes = String(b.commercial_notes || '').trim();

            const seqRow = await cGet(`SELECT COALESCE(MAX(id), 0) + 1 as nextId FROM credit_requests`);
            const request_code = `CRD-${String(seqRow.nextId).padStart(4, '0')}`;
            const nowIso = new Date().toISOString();

            const exposure = await scanClientOpenMrpExposure(client_name, client_cnpj);
            const timeline = [{
                at: nowIso,
                by: seller_name,
                text: `Solicitação aberta (${requested_terms_desc} • R$ ${total_value.toLocaleString('pt-BR', { minimumFractionDigits: 2 })})${exposure.hasOpenExposure ? ` — Radar MRP detectou ${exposure.totalOpenCards} card(s) aberto(s) deste cliente!` : ''}.`
            }];

            await cRun(
                `INSERT INTO credit_requests (
                    request_code, stage, is_urgent_closing,
                    client_name, client_cnpj, client_cnpj_clean, client_city_uf,
                    seller_name, requester_username, sale_type, equipment_summary,
                    total_value, requested_downpayment_pct, requested_installments, requested_terms_desc, commercial_notes,
                    fin_serasa_status, decision_status, timeline_json, created_at, updated_at
                ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDENTE', 'PENDING', ?, ?, ?)`,
                [
                    request_code, is_urgent_closing,
                    client_name, client_cnpj, cleanDigits(client_cnpj), String(b.client_city_uf || '').trim(),
                    seller_name, req.user.username || '', sale_type, equipment_summary,
                    total_value, downPct, installments, requested_terms_desc, commercial_notes,
                    JSON.stringify(timeline), nowIso, nowIso
                ]
            );

            res.json({ success: true, request_code, mrp_exposure: exposure });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // 2) Triagem do Financeiro (Anexar Serasa + Aprovar na Alçada Padrão OU Subir p/ Alçada do Gilson)
    app.post(
        '/api/credit-approval-test/requests/:id/finance-triage',
        authenticateToken,
        requireCreditPilotAccess,
        upload.single('serasa_file'),
        async (req, res) => {
            try {
                const id = parseInt(req.params.id, 10);
                const row = await cGet(`SELECT * FROM credit_requests WHERE id = ?`, [id]);
                if (!row) return res.status(404).json({ error: 'Solicitação não encontrada.' });

                const b = req.body || {};
                const action = String(b.action || 'ESCALATE_DIRECTOR').toUpperCase().trim(); // 'APPROVE_FINANCE' | 'ESCALATE_DIRECTOR'
                const fin_analyst_name = String(b.fin_analyst_name || 'Financeiro (Rodolfo / Fernanda)').trim();
                const fin_serasa_status = String(b.fin_serasa_status || 'LIMPO').trim();
                const fin_erp_history_status = String(b.fin_erp_history_status || '').trim();
                const fin_opinion_notes = String(b.fin_opinion_notes || '').trim();

                let savedFile = row.serasa_attachment_file || '';
                let savedOrig = row.serasa_attachment_name || '';
                if (req.file && req.file.buffer && req.file.buffer.length > 0) {
                    const orig = path.basename(req.file.originalname || 'serasa.jpg');
                    const ext = path.extname(orig).toLowerCase() || '.jpg';
                    savedFile = `serasa_${id}_${Date.now()}${ext}`;
                    savedOrig = orig;
                    fs.writeFileSync(path.join(CREDIT_ATTACH_DIR, savedFile), req.file.buffer);
                }

                const nowIso = new Date().toISOString();
                let timeline = [];
                try { timeline = JSON.parse(row.timeline_json || '[]'); } catch (e) {}

                if (action === 'APPROVE_FINANCE') {
                    const validUntil = new Date(Date.now() + 30 * 86400 * 1000).toISOString().slice(0, 10);
                    timeline.push({
                        at: nowIso,
                        by: fin_analyst_name,
                        text: `✅ Aprovado direto na alçada do Financeiro (${fin_serasa_status}). Condição liberada: ${row.requested_terms_desc}.`
                    });
                    await cRun(
                        `UPDATE credit_requests
                         SET stage = 3, fin_analyst_name = ?, fin_serasa_status = ?, fin_erp_history_status = ?, fin_opinion_notes = ?,
                             serasa_attachment_file = ?, serasa_attachment_name = ?,
                             decision_status = 'APPROVED_FINANCE', approved_by = ?, approved_at = ?, valid_until = ?,
                             approved_downpayment_pct = ?, approved_installments = ?, approved_condition_text = ?,
                             timeline_json = ?, updated_at = ?
                         WHERE id = ?`,
                        [
                            fin_analyst_name, fin_serasa_status, fin_erp_history_status, fin_opinion_notes,
                            savedFile, savedOrig,
                            `${fin_analyst_name} (Alçada Financeiro)`, nowIso, validUntil,
                            row.requested_downpayment_pct, row.requested_installments, row.requested_terms_desc,
                            JSON.stringify(timeline), nowIso, id
                        ]
                    );
                } else {
                    timeline.push({
                        at: nowIso,
                        by: fin_analyst_name,
                        text: `👑 Triagem Serasa concluída (${fin_serasa_status}) → Subiu para Alçada do Gilson. ${fin_opinion_notes ? 'Parecer: ' + fin_opinion_notes : ''}`
                    });
                    await cRun(
                        `UPDATE credit_requests
                         SET stage = 2, fin_analyst_name = ?, fin_serasa_status = ?, fin_erp_history_status = ?, fin_opinion_notes = ?,
                             serasa_attachment_file = ?, serasa_attachment_name = ?,
                             decision_status = 'PENDING_DIRECTOR', timeline_json = ?, updated_at = ?
                         WHERE id = ?`,
                        [
                            fin_analyst_name, fin_serasa_status, fin_erp_history_status, fin_opinion_notes,
                            savedFile, savedOrig,
                            JSON.stringify(timeline), nowIso, id
                        ]
                    );
                }

                res.json({ success: true });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        }
    );

    // 3) Decisão Executiva do Gilson em 1 Clique (Aprovar / Aprovar c/ Condição / Reprovar)
    app.post('/api/credit-approval-test/requests/:id/director-decision', authenticateToken, requireCreditPilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const row = await cGet(`SELECT * FROM credit_requests WHERE id = ?`, [id]);
            if (!row) return res.status(404).json({ error: 'Solicitação não encontrada.' });

            const b = req.body || {};
            const decision = String(b.decision || 'APPROVED_DIRECTOR').toUpperCase().trim();
            const nowIso = new Date().toISOString();
            const validUntil = new Date(Date.now() + 30 * 86400 * 1000).toISOString().slice(0, 10);
            let timeline = [];
            try { timeline = JSON.parse(row.timeline_json || '[]'); } catch (e) {}

            let finalDownPct = row.requested_downpayment_pct;
            let finalInst = row.requested_installments;
            let finalConditionText = row.requested_terms_desc;

            if (decision === 'APPROVED_WITH_CONDITION') {
                finalDownPct = b.approved_downpayment_pct !== undefined ? (parseFloat(b.approved_downpayment_pct) || 0) : row.requested_downpayment_pct;
                finalInst = b.approved_installments !== undefined ? (parseInt(b.approved_installments, 10) || 1) : row.requested_installments;
                finalConditionText = String(b.approved_condition_text || '').trim() || `Aprovado com entrada mínima de ${finalDownPct}% + máx. ${finalInst}x boleto`;
                timeline.push({
                    at: nowIso,
                    by: 'Gilson Donato (Diretoria)',
                    text: `⚠️ Aprovado com Condição Especial (Trava Faturamento): ${finalConditionText}`
                });
            } else if (decision === 'REJECTED_CREDIT') {
                finalDownPct = 100;
                finalInst = 1;
                finalConditionText = String(b.approved_condition_text || '').trim() || 'Crédito a prazo reprovado — atender somente À Vista, Cartão ou Financiamento Bancário.';
                timeline.push({
                    at: nowIso,
                    by: 'Gilson Donato (Diretoria)',
                    text: `❌ Reprovado p/ faturamento a prazo: ${finalConditionText}`
                });
            } else {
                timeline.push({
                    at: nowIso,
                    by: 'Gilson Donato (Diretoria)',
                    text: `✅ Aprovado pela Diretoria conforme solicitado (${row.requested_terms_desc}).`
                });
            }

            await cRun(
                `UPDATE credit_requests
                 SET stage = 3, decision_status = ?, approved_by = 'Gilson Donato', approved_at = ?, valid_until = ?,
                     approved_downpayment_pct = ?, approved_installments = ?, approved_condition_text = ?,
                     timeline_json = ?, updated_at = ?
                 WHERE id = ?`,
                [
                    decision, nowIso, validUntil,
                    finalDownPct, finalInst, finalConditionText,
                    JSON.stringify(timeline), nowIso, id
                ]
            );

            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/credit-approval-test/requests/:id', authenticateToken, requireCreditPilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const row = await cGet(`SELECT * FROM credit_requests WHERE id = ?`, [id]);
            if (row && row.serasa_attachment_file) {
                const fp = path.join(CREDIT_ATTACH_DIR, path.basename(row.serasa_attachment_file));
                if (fs.existsSync(fp)) {
                    try { fs.unlinkSync(fp); } catch (e) {}
                }
            }
            await cRun(`DELETE FROM credit_requests WHERE id = ?`, [id]);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/credit-approval-test/attachments/:filename', authenticateToken, requireCreditPilotAccess, (req, res) => {
        const safe = path.basename(String(req.params.filename || '').trim());
        const fp = path.join(CREDIT_ATTACH_DIR, safe);
        if (!safe || !fs.existsSync(fp)) return res.status(404).json({ error: 'Anexo não encontrado.' });
        res.sendFile(fp);
    });

    // =========================================================================
    // BALCÃO RÁPIDO INTERNO (4 BOTÕES — SUBSTITUI CHAMADOS CURTOS DO NEXT BP)
    // =========================================================================
    app.post('/api/credit-approval-test/quick-requests', authenticateToken, requireCreditPilotAccess, async (req, res) => {
        try {
            const b = req.body || {};
            const quick_type = String(b.quick_type || 'COTACAO_FRETE').trim();
            const qDef = QUICK_REQUEST_TYPES.find((q) => q.code === quick_type) || QUICK_REQUEST_TYPES[0];
            const client_or_item = String(b.client_or_item || '').trim();
            const request_details = String(b.request_details || '').trim();
            if (!client_or_item || !request_details) {
                return res.status(400).json({ error: 'Informe o Cliente/Item e o detalhe objetivo da solicitação.' });
            }
            const seqRow = await cGet(`SELECT COALESCE(MAX(id), 0) + 1 as nextId FROM internal_quick_requests`);
            const req_code = `BAL-${String(seqRow.nextId).padStart(4, '0')}`;
            const nowIso = new Date().toISOString();

            await cRun(
                `INSERT INTO internal_quick_requests (
                    req_code, quick_type, status, client_or_item, client_cnpj,
                    requester_name, target_sector_label, request_details, created_at
                ) VALUES (?, ?, 'OPEN', ?, ?, ?, ?, ?, ?)`,
                [
                    req_code, qDef.code, client_or_item, formatCnpjCpf(b.client_cnpj || ''),
                    String(b.requester_name || 'Comercial').trim(), qDef.sector, request_details, nowIso
                ]
            );
            res.json({ success: true, req_code });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/credit-approval-test/quick-requests/:id/resolve', authenticateToken, requireCreditPilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const b = req.body || {};
            const response_solution = String(b.response_solution || '').trim();
            if (!response_solution) return res.status(400).json({ error: 'Informe a resposta/link/valor para concluir.' });
            await cRun(
                `UPDATE internal_quick_requests
                 SET status = 'DONE', response_solution = ?, responder_name = ?, resolved_at = ?
                 WHERE id = ?`,
                [response_solution, String(b.responder_name || 'Setor Responsável').trim(), new Date().toISOString(), id]
            );
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Controle administrativo do Laboratório (Restaurar Exemplos / Zerar / Convidar Líderes)
    app.post('/api/credit-approval-test/reset-demo', authenticateToken, async (req, res) => {
        try {
            if (!isGilsonDirector(req.user)) return res.status(403).json({ error: 'Exclusivo Gilson.' });
            const mode = (req.body && req.body.mode) || 'SEED_DEMO';
            await cRun(`DELETE FROM credit_requests`);
            await cRun(`DELETE FROM internal_quick_requests`);
            if (mode !== 'CLEAR_ALL') {
                await seedCreditDemoData();
            }
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.put('/api/credit-approval-test/pilot-access', authenticateToken, async (req, res) => {
        try {
            if (!isGilsonDirector(req.user)) return res.status(403).json({ error: 'Exclusivo Gilson.' });
            const list = Array.isArray(req.body && req.body.guestUsers) ? req.body.guestUsers : [];
            const cleaned = [...new Set(list.map((x) => String(x || '').toLowerCase().trim()).filter(Boolean))];
            pilotGuestUsers = new Set(cleaned);
            await cRun(
                `INSERT OR REPLACE INTO credit_pilot_settings (setting_key, setting_val, updated_at) VALUES ('pilot_guest_users', ?, ?)`,
                [JSON.stringify(cleaned), new Date().toISOString()]
            );
            res.json({ success: true, guestUsers: cleaned });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
};
