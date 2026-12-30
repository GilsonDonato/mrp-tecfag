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

    // =========================================================================
    // CATÁLOGO OFICIAL DOS 65 CHECKLISTS DE PRÉ-VENDA TECFAG (29 CATEGORIAS — 100% SEM PAPEL)
    // Extraídos diretamente dos formulários .docx oficiais (Checklists Ordenadas)
    // =========================================================================
    const OFFICIAL_CATALOG_PATH = path.join(__dirname, 'official-checklists-catalog.json');
    const rawCatalogData = JSON.parse(fs.readFileSync(OFFICIAL_CATALOG_PATH, 'utf8'));
    const OFFICIAL_TEMPLATES_LIST = Array.isArray(rawCatalogData.templates) ? rawCatalogData.templates : [];

    const CHECKLIST_PROFILES = {};
    for (const tpl of OFFICIAL_TEMPLATES_LIST) {
        CHECKLIST_PROFILES[tpl.id] = tpl;
    }

    const OFFICIAL_CATEGORIES = [...new Set(OFFICIAL_TEMPLATES_LIST.map((t) => t.category))].sort((a, b) => a.localeCompare(b, 'pt-BR'));

    const DEFAULT_TEMPLATE_ID = 'TPL_SELADORAS_SELADORA_CONTINUA_FR_FRD_FRM_SCI_E_SF';
    const LEGACY_PROFILE_ALIASES = {
        PNEUMATICA_ENVASE: 'TPL_ENVASADORAS_ENVASADORA_SEMIAUTOMATICA_PARA_PRODUTOS_PASTOSOS_DGF',
        ELETRICA_INDUSTRIAL_TERMICA: 'TPL_SELADORAS_SELADORA_EM_L_AUTOMATICA_COM_TUNEL_DE_ENCOLHIMENTO_ASS',
        AUTOMACAO_LINHA_PERSONNALITE: 'TPL_ROTULADORAS_ROTULADORA_AUTOMATICA_COM_TUNEL_UV_SSL200_UBM',
        PADRAO_SEMIAUTOMATICA: 'TPL_FECHADORAS_E_SELADORAS_DE_CAIXAS_SELADORA_FECHADORA_DE_CAIXAS_AS'
    };

    function resolveOfficialProfileId(candidateId) {
        if (candidateId && CHECKLIST_PROFILES[candidateId]) return candidateId;
        if (candidateId && LEGACY_PROFILE_ALIASES[candidateId] && CHECKLIST_PROFILES[LEGACY_PROFILE_ALIASES[candidateId]]) {
            return LEGACY_PROFILE_ALIASES[candidateId];
        }
        return CHECKLIST_PROFILES[DEFAULT_TEMPLATE_ID] ? DEFAULT_TEMPLATE_ID : OFFICIAL_TEMPLATES_LIST[0].id;
    }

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
        { stage: 3, key: 'FINANCEIRO', title: '3. Espelho Next & Faturamento', ownerRole: 'FINANCEIRO', ownerLabel: 'Financeiro (Fernanda)', color: '#f59e0b', sla: 'Até 4h úteis' },
        { stage: 4, key: 'POSVENDA', title: '4. Pós-Venda & Start Técnico', ownerRole: 'POSVENDA', ownerLabel: 'Pós-Venda (Patrícia / Raiane)', color: '#ec4899', sla: 'Acompanhamento' }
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

    // Índice pré-ordenado dos códigos de modelo (do mais específico/longo para o mais curto) para matching instantâneo nos 65 templates
    const SORTED_MODEL_TOKEN_INDEX = [];
    for (const tpl of OFFICIAL_TEMPLATES_LIST) {
        for (const rawTok of (tpl.modelTokens || [])) {
            const cleanTok = String(rawTok || '').toUpperCase().trim();
            const compactTok = cleanTok.replace(/[^A-Z0-9]/g, '');
            if (compactTok.length >= 2) {
                SORTED_MODEL_TOKEN_INDEX.push({
                    templateId: tpl.id,
                    rawTok: cleanTok,
                    compactTok,
                    len: compactTok.length
                });
            }
        }
    }
    SORTED_MODEL_TOKEN_INDEX.sort((a, b) => b.len - a.len);

    function normalizeSearchStem(str) {
        return String(str || '')
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .toUpperCase();
    }

    function detectProfileFromProduct(sku, name, group, vendorCode = '') {
        const s = String(sku || '').toUpperCase().trim();
        const rawText = `${s} ${String(vendorCode || '')} ${String(name || '')} ${String(group || '')}`;
        const text = normalizeSearchStem(rawText);

        const isSparePart = s.startsWith('PAAC') || s.startsWith('PAPC') ||
            /(FITA TEFLON|CINTO TEFLON|RESISTENCIA|CORREIA DENTADA|ACRILICO|MOLA DO|MANIPULO|CARCACA|AMORTECEDOR)/.test(text);

        // 1) Match exato de código/prefixo de modelo (ex: MY-380, DGF500 -> DGF, BF650 -> BF, FXJ6050 -> FXJ, FRD1000 -> FRD, FQL450A)
        const words = text.split(/[^A-Z0-9]+/).filter(Boolean);
        let matchedId = '';

        for (const entry of SORTED_MODEL_TOKEN_INDEX) {
            const tok = entry.compactTok;
            if (tok.length >= 4) {
                if (words.some((w) => w === tok || w.startsWith(tok)) || text.replace(/[^A-Z0-9]/g, '').includes(tok)) {
                    matchedId = entry.templateId;
                    break;
                }
            } else {
                // Tokens curtos de 2-3 letras (BF, FL, DZ, SW, FXJ, DGF, FRD): exige início de código de modelo seguido de dígito ou palavra exata
                const prefixDigitRe = new RegExp(`\\b${tok}[-\\s]?\\d`, 'i');
                if (words.includes(tok) || prefixDigitRe.test(text)) {
                    matchedId = entry.templateId;
                    break;
                }
            }
        }

        // 2) Fallback semântico por palavras-chave contra os títulos dos 65 formulários oficiais
        if (!matchedId) {
            const stopWords = new Set(['PARA', 'COM', 'SEM', 'POR', 'DOS', 'DAS', 'TIPO', 'ACO', 'INOX']);
            const queryTokens = words.filter((w) => w.length >= 4 && !stopWords.has(w));
            let bestScore = 0;
            for (const tpl of OFFICIAL_TEMPLATES_LIST) {
                const tplHay = normalizeSearchStem(`${tpl.category} ${tpl.subCategory} ${tpl.fileTitle} ${tpl.docTitle}`);
                let score = 0;
                for (const qt of queryTokens) {
                    const stem = qt.slice(0, Math.min(qt.length, 6));
                    if (tplHay.includes(qt)) score += 3;
                    else if (stem.length >= 5 && tplHay.includes(stem)) score += 2;
                }
                if (score > bestScore) {
                    bestScore = score;
                    matchedId = tpl.id;
                }
            }
        }

        const profileId = resolveOfficialProfileId(matchedId || DEFAULT_TEMPLATE_ID);
        return {
            profileId,
            isSparePart,
            eligibilityTag: isSparePart ? 'ISENTO_PECA_INSUMO' : 'ELEGIVEL_CHECKLIST_65_OFICIAIS'
        };
    }

    function normalizeAnswerString(val) {
        if (Array.isArray(val)) {
            return val.map((x) => String(x || '').trim()).filter(Boolean).join(', ');
        }
        return String(val == null ? '' : val).trim();
    }

    function evaluateChecklistHealth(profileId, checklistAnswers, isRepeatPurchase = false) {
        const resolvedId = resolveOfficialProfileId(profileId);
        const profile = CHECKLIST_PROFILES[resolvedId];
        const answers = (checklistAnswers && typeof checklistAnswers === 'object') ? checklistAnswers : {};
        const repeatMode = !!isRepeatPurchase;

        let totalMandatory = 0;
        let answeredOk = 0;
        let blockingItems = [];
        let missingItems = [];

        const sections = Array.isArray(profile.sections) ? profile.sections : [];
        for (const sec of sections) {
            for (const field of (sec.fields || [])) {
                const isMandatoryNow = repeatMode ? !!field.alwaysRequiredOnRepeat : !!field.required;
                const rawAns = answers[field.id];
                const strVal = normalizeAnswerString(rawAns);
                const valNorm = normalizeSearchStem(strVal);

                // Verifica trava crítica de incompatibilidade (ex: AR COMPRIMIDO DISPONÍVEL? = Não) mesmo se estiver preenchido!
                if (field.blocksOnNo && (valNorm === 'NAO' || /^NAO\b/.test(valNorm))) {
                    if (isMandatoryNow) totalMandatory++;
                    blockingItems.push({
                        id: field.id,
                        label: field.label,
                        sectionTitle: sec.title,
                        answerLabel: 'Não possui Ar Comprimido disponível (Exige compressor p/ liberar NF)'
                    });
                    continue;
                }

                if (!isMandatoryNow) continue;
                totalMandatory++;

                if (!strVal) {
                    missingItems.push(field.label);
                    continue;
                }

                answeredOk++;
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
            isRepeatPurchase: repeatMode,
            totalMandatory,
            answeredOk,
            blockingItems,
            missingItems,
            percent: totalMandatory > 0 ? Math.round((answeredOk / totalMandatory) * 100) : 100
        };
    }

    // Gerador auxiliar de preenchimento realista para os cards de demonstração usando os campos reais dos 65 templates
    function buildDemoAnswersForOfficialTemplate(profileId, customOverridesByLabelRegex = []) {
        const tpl = CHECKLIST_PROFILES[resolveOfficialProfileId(profileId)];
        const ans = {};
        if (!tpl || !Array.isArray(tpl.sections)) return ans;

        for (const sec of tpl.sections) {
            for (const f of (sec.fields || [])) {
                let matchedCustom = false;
                for (const rule of customOverridesByLabelRegex) {
                    if (rule.re.test(f.label)) {
                        ans[f.id] = rule.value;
                        matchedCustom = true;
                        break;
                    }
                }
                if (matchedCustom) continue;

                if (f.type === 'choice' && Array.isArray(f.options) && f.options.length > 0) {
                    // Por padrão escolhe a opção positiva ("Sim" quando for Ar Comprimido, ou primeira opção válida)
                    if (f.blocksOnNo) {
                        ans[f.id] = f.options.find((o) => /^sim$/i.test(o)) || f.options[0];
                    } else if (/AQUECIMENTO|ESPUMA|LIMITA[ÇC][ÃA]O|NR12|DIFERENTES/i.test(f.label)) {
                        ans[f.id] = f.options.find((o) => /^n[ãa]o$/i.test(o)) || f.options[0];
                    } else {
                        ans[f.id] = f.options[0];
                    }
                } else if (f.type === 'multichoice' && Array.isArray(f.options) && f.options.length > 0) {
                    if (/INTEGRA[ÇC][ÃA]O/i.test(f.label)) {
                        const indep = f.options.find((o) => /n[ãa]o|independente/i.test(o));
                        ans[f.id] = [indep || f.options[0]];
                    } else {
                        ans[f.id] = [f.options[0]];
                    }
                } else if (f.required || f.alwaysRequiredOnRepeat) {
                    if (/TENS[ÃA]O|VOLTAGEM/i.test(f.label)) ans[f.id] = '220V Monofásico';
                    else if (/DIMENS/i.test(f.label)) ans[f.id] = '220 x 140 x 85 mm (padrão validado)';
                    else if (/TOLER[ÂA]NCIA/i.test(f.label)) ans[f.id] = '± 2%';
                    else if (/TEMPO\s+DE\s+TRABALHO/i.test(f.label)) ans[f.id] = '8 horas/dia';
                    else if (/PRODU[ÇC][ÃA]O\s+DI[ÁA]RIA/i.test(f.label)) ans[f.id] = '2.500 unidades/dia';
                    else if (/PRODUTIVIDADE|RITMO/i.test(f.label)) ans[f.id] = '35 unidades/min';
                    else if (/QUANTIDADE\s+M[ÍI]NIMA/i.test(f.label)) ans[f.id] = '100';
                    else if (/QUANTIDADE\s+M[ÁA]XIMA/i.test(f.label)) ans[f.id] = '500';
                    else ans[f.id] = 'Validado conforme proposta comercial';
                }
            }
        }
        return ans;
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
                checklist_profile TEXT NOT NULL DEFAULT 'TPL_ENVASADORAS_ENVASADORA_SEMIAUTOMATICA_PARA_PRODUTOS_PASTOSOS_DGF',
                is_repeat_purchase INTEGER NOT NULL DEFAULT 0,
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
                proposal_filename TEXT DEFAULT '',
                proposal_original_name TEXT DEFAULT '',
                proposal_extracted_json TEXT DEFAULT '{}',
                sales_order_filename TEXT DEFAULT '',
                sales_order_original_name TEXT DEFAULT '',
                sales_order_extracted_json TEXT DEFAULT '{}',
                mirror_audit_json TEXT DEFAULT '{}',
                mirror_override_justification TEXT DEFAULT '',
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
                `ALTER TABLE checklist_test_orders ADD COLUMN proposal_filename TEXT DEFAULT ''`,
                `ALTER TABLE checklist_test_orders ADD COLUMN proposal_original_name TEXT DEFAULT ''`,
                `ALTER TABLE checklist_test_orders ADD COLUMN proposal_extracted_json TEXT DEFAULT '{}'`,
                `ALTER TABLE checklist_test_orders ADD COLUMN sales_order_filename TEXT DEFAULT ''`,
                `ALTER TABLE checklist_test_orders ADD COLUMN sales_order_original_name TEXT DEFAULT ''`,
                `ALTER TABLE checklist_test_orders ADD COLUMN sales_order_extracted_json TEXT DEFAULT '{}'`,
                `ALTER TABLE checklist_test_orders ADD COLUMN mirror_audit_json TEXT DEFAULT '{}'`,
                `ALTER TABLE checklist_test_orders ADD COLUMN mirror_override_justification TEXT DEFAULT ''`,
                `ALTER TABLE checklist_test_orders ADD COLUMN completed_at TEXT DEFAULT ''`,
                `ALTER TABLE checklist_test_orders ADD COLUMN is_repeat_purchase INTEGER NOT NULL DEFAULT 0`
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

            // Migração idempotente para o fluxo enxuto de 4 etapas (Estoque opera 100% no NEXT ONE)
            const mig4Flag = await dbGet(`SELECT setting_value FROM checklist_pilot_settings WHERE setting_key = 'migrated_4_stages_v1'`);
            if (!mig4Flag) {
                await dbRun(`UPDATE checklist_test_orders SET stage = 4 WHERE stage > 4`);
                await dbRun(
                    `INSERT OR REPLACE INTO checklist_pilot_settings (setting_key, setting_value, updated_at) VALUES ('migrated_4_stages_v1', '1', ?)`,
                    [new Date().toISOString()]
                );
            }

            // Pré-liberação automática da Patrícia (contato@tecfag.com.br) para validação do Pós-Venda
            const patFlag = await dbGet(`SELECT setting_value FROM checklist_pilot_settings WHERE setting_key = 'seeded_patricia_pilot_v1'`);
            if (!patFlag) {
                let currentGuests = [];
                const gRow = await dbGet(`SELECT setting_value FROM checklist_pilot_settings WHERE setting_key = 'pilot_guest_users_json'`);
                if (gRow && gRow.setting_value) {
                    try { currentGuests = JSON.parse(gRow.setting_value) || []; } catch (e) { currentGuests = []; }
                }
                if (!currentGuests.map((u) => String(u).toLowerCase()).includes('contato@tecfag.com.br')) {
                    currentGuests.push('contato@tecfag.com.br');
                }
                await dbRun(
                    `INSERT OR REPLACE INTO checklist_pilot_settings (setting_key, setting_value, updated_at) VALUES ('pilot_guest_users_json', ?, ?)`,
                    [JSON.stringify(currentGuests), new Date().toISOString()]
                );
                await dbRun(
                    `INSERT OR REPLACE INTO checklist_pilot_settings (setting_key, setting_value, updated_at) VALUES ('seeded_patricia_pilot_v1', '1', ?)`,
                    [new Date().toISOString()]
                );
            }

            // Migração idempotente para os 65 Formulários Oficiais Digitais (atualiza os cards demo e adiciona o caso real Top-Print / MY-380 enviado pela Patrícia)
            const mig65Flag = await dbGet(`SELECT setting_value FROM checklist_pilot_settings WHERE setting_key = 'migrated_65_official_templates_v1'`);
            if (!mig65Flag) {
                await upgradeExistingDemoCardsToOfficial65();
                await dbRun(
                    `INSERT OR REPLACE INTO checklist_pilot_settings (setting_key, setting_value, updated_at) VALUES ('migrated_65_official_templates_v1', '1', ?)`,
                    [new Date().toISOString()]
                );
            }
        } catch (err) {
            console.error('[CHECKLIST TESTE DB] Erro ao inicializar tabelas:', err.message);
        }
    }

    async function seedTopPrintMy380Card() {
        const now = new Date();
        const iso = (offsetHours) => new Date(now.getTime() + offsetHours * 3600 * 1000).toISOString();
        const tplMy380 = 'TPL_DATADORAS_DATADOR_AUTOMATICO_CONTINUO_MY_380';
        const my380Checklist = {
            s3_cor_da_impressao_1: 'Preta',
            s5_operacao_prevista_1: 'Independente',
            s6_amostras_para_teste_1: 'Não',
            s6_tem_modelo_de_impressao_2: 'Não',
            s7_tensao_disponivel_na_rede_1: '220V',
            s7_rede_eletrica_2: 'Monofásica',
            s8_seguranca_exigida_nr12_1: 'Não',
            s8_acesso_facilitado_para_manutencao_2: 'Sim',
            s8_suporte_necessario_3: ['Dispensa (Cliente já opera)'],
            s8_observacoes_4: 'Recompra: cliente já opera o mesmo equipamento MY-380 na planta.'
        };
        const my380Timeline = [
            {
                at: iso(-3),
                actor: 'Beatriz Ribeiro',
                role: 'Comercial',
                type: 'CREATED',
                text: 'Checklist Oficial Digital "Datador Automático Contínuo (MY-380)" preenchido 100% sem papel com modo 🔄 Recompra ativo (Tensão 220V Monofásica, NR12 e Suporte confirmados).'
            }
        ];

        await dbRun(`DELETE FROM checklist_test_orders WHERE proposta_next = '0026025' AND client_name LIKE 'TOP-PRINT%'`);
        const code = await generateNextCardCode();
        await dbRun(`INSERT INTO checklist_test_orders (
            card_code, erp_order_number, proposta_next, client_name, client_cnpj,
            client_contact_name, client_contact_phone, client_city_uf,
            seller_name, seller_email, order_value_brl, payment_terms,
            machine_sku, machine_name, machine_qty, checklist_profile, is_repeat_purchase, checklist_json, checklist_notes,
            stage, is_completed, is_blocked,
            timeline_json, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 1, 0, 0, ?, 1, ?, ?)`, [
            code,
            '',
            '0026025',
            'TOP-PRINT DATADORES LTDA',
            '28.450.190/0001-84',
            'Depto. Compras Top-Print',
            '(11) 99120-4500',
            'São Paulo / SP',
            'Beatriz Ribeiro',
            'vendas7@tecfag.com.br',
            5490.00,
            'Boleto 28 dias',
            'PAMQIPSA002',
            'Datador Automático Contínuo Tinta Sólida - MY-380',
            1,
            tplMy380,
            JSON.stringify(my380Checklist),
            'Exemplo real enviado pela Patrícia convertido para 100% digital sem papel (com Modo Recompra inteligente).',
            JSON.stringify(my380Timeline),
            iso(-3),
            iso(-1)
        ]);
    }

    async function upgradeExistingDemoCardsToOfficial65() {
        const tplDgf = 'TPL_ENVASADORAS_ENVASADORA_SEMIAUTOMATICA_PARA_PRODUTOS_PASTOSOS_DGF';
        const tplBf = 'TPL_SELADORAS_SELADORA_EM_L_AUTOMATICA_COM_TUNEL_DE_ENCOLHIMENTO_ASS';
        const tplFxj = 'TPL_FECHADORAS_E_SELADORAS_DE_CAIXAS_SELADORA_FECHADORA_DE_CAIXAS_AS';
        const tplFrd = 'TPL_SELADORAS_SELADORA_CONTINUA_FR_FRD_FRM_SCI_E_SF';

        const rows = await dbAll(`SELECT id, card_code, stage, is_blocked, checklist_profile, machine_sku, machine_name FROM checklist_test_orders`);
        for (const r of rows) {
            if (r.card_code === 'CHK-PILOTO-001') {
                const ans1 = buildDemoAnswersForOfficialTemplate(tplDgf, [
                    { re: /NOME\s*\/\s*TIPO\s+DE\s+PRODUTO/i, value: 'Molho de pimenta artesanal com sementes e condimentos' },
                    { re: /CARACTER[ÍI]STICA/i, value: ['Viscoso', 'Com partículas'] },
                    { re: /PART[ÍI]CULAS\s+S[ÓO]LIDAS/i, value: 'Sim' },
                    { re: /AR\s+COMPRIMIDO\s+DISPON[ÍI]VEL/i, value: r.stage >= 3 ? 'Sim' : 'Não' },
                    { re: /TENS[ÃA]O/i, value: '220V Monofásico' }
                ]);
                await dbRun(`UPDATE checklist_test_orders SET checklist_profile = ?, checklist_json = ? WHERE id = ?`, [tplDgf, JSON.stringify(ans1), r.id]);
            } else if (r.card_code === 'CHK-PILOTO-002') {
                const ans2 = buildDemoAnswersForOfficialTemplate(tplBf, [
                    { re: /NOME\s*\/\s*TIPO\s+DE\s+PRODUTO/i, value: 'Frascos químicos em bandeja coletiva 320x220x160mm' },
                    { re: /TENS[ÃA]O/i, value: '380V Trifásico' },
                    { re: /AR\s+COMPRIMIDO\s+DISPON[ÍI]VEL/i, value: 'Sim' },
                    { re: /PRESS[ÃA]O/i, value: '8 bar estabilizado' }
                ]);
                await dbRun(`UPDATE checklist_test_orders SET checklist_profile = ?, checklist_json = ? WHERE id = ?`, [tplBf, JSON.stringify(ans2), r.id]);
            } else if (r.card_code === 'CHK-PILOTO-003') {
                const ans3 = buildDemoAnswersForOfficialTemplate(tplFxj, [
                    { re: /TENS[ÃA]O/i, value: '220V Monofásico' }
                ]);
                await dbRun(`UPDATE checklist_test_orders SET checklist_profile = ?, checklist_json = ? WHERE id = ?`, [tplFxj, JSON.stringify(ans3), r.id]);
            } else if (r.card_code === 'CHK-PILOTO-004') {
                const ans4 = buildDemoAnswersForOfficialTemplate(tplFrd, [
                    { re: /TENS[ÃA]O/i, value: '220V Monofásico' }
                ]);
                await dbRun(`UPDATE checklist_test_orders SET checklist_profile = ?, checklist_json = ? WHERE id = ?`, [tplFrd, JSON.stringify(ans4), r.id]);
            } else if (!CHECKLIST_PROFILES[r.checklist_profile]) {
                const det = detectProfileFromProduct(r.machine_sku, r.machine_name, '');
                const autoAns = buildDemoAnswersForOfficialTemplate(det.profileId);
                await dbRun(`UPDATE checklist_test_orders SET checklist_profile = ?, checklist_json = ? WHERE id = ?`, [det.profileId, JSON.stringify(autoAns), r.id]);
            }
        }
        await seedTopPrintMy380Card();
    }

    async function seedDemoScenarios() {
        const now = new Date();
        const iso = (offsetHours) => new Date(now.getTime() + offsetHours * 3600 * 1000).toISOString();

        const tplDgf = 'TPL_ENVASADORAS_ENVASADORA_SEMIAUTOMATICA_PARA_PRODUTOS_PASTOSOS_DGF';
        const tplBf = 'TPL_SELADORAS_SELADORA_EM_L_AUTOMATICA_COM_TUNEL_DE_ENCOLHIMENTO_ASS';
        const tplFxj = 'TPL_FECHADORAS_E_SELADORAS_DE_CAIXAS_SELADORA_FECHADORA_DE_CAIXAS_AS';

        await dbRun(`DELETE FROM checklist_test_orders WHERE is_demo = 1 OR card_code IN ('CHK-PILOTO-001', 'CHK-PILOTO-002', 'CHK-PILOTO-003', 'CHK-PILOTO-004')`);

        // CENÁRIO 1: Caso real simulado da D FAZENDA ALIMENTOS (DGF 500) — Formulário Oficial "Envasadora Pastosos (DGF e DGF2)" retido na Etapa 2 por Ar Comprimido = Não!
        const demo1Checklist = buildDemoAnswersForOfficialTemplate(tplDgf, [
            { re: /NOME\s*\/\s*TIPO\s+DE\s+PRODUTO/i, value: 'Molho de pimenta artesanal com sementes e condimentos' },
            { re: /CARACTER[ÍI]STICA/i, value: ['Viscoso', 'Com partículas'] },
            { re: /PART[ÍI]CULAS\s+S[ÓO]LIDAS/i, value: 'Sim' },
            { re: /AR\s+COMPRIMIDO\s+DISPON[ÍI]VEL/i, value: 'Não' },
            { re: /TENS[ÃA]O/i, value: '220V Monofásico' }
        ]);
        const demo1Timeline = [
            {
                at: iso(-28),
                actor: 'Denise Gomes',
                role: 'Comercial',
                type: 'CREATED',
                text: 'Pedido 0088871 enviado para passagem de bastão com o Checklist Oficial Digital "Envasadora Semiautomática para Produtos Pastosos (DGF e DGF2)".'
            },
            {
                at: iso(-24),
                actor: 'Rafaela Lima (Simulação)',
                role: 'Back Office',
                type: 'BLOCKED',
                category: '💨 Falta de Ar Comprimido / Compressor no Cliente',
                text: 'TRAVA PRÉ-NF ACIONADA: No bloco 7 (Infraestrutura) do Checklist Oficial DGF/DGF2 consta "AR COMPRIMIDO DISPONÍVEL? = Não" (máquina exige 6 bar). Faturamento suspenso preventivamente antes de emitir NF.'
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
            tplDgf,
            JSON.stringify(demo1Checklist),
            'Cláusula aprovada p/ sucção a 1 metro de altura e produto com sementes; pendente confirmação de aquisição do compressor 6 bar pelo cliente.',
            2,
            'INFRA_AR_COMPRIMIDO',
            'DGF 500 exige ar comprimido (6 bar) e no Checklist Oficial consta que o cliente NÃO possui compressor instalado. Nota Fiscal travada preventivamente até alinhamento Comercial + Pós-Venda.',
            'Comercial (Vinícius Vidotti / Denise) + Pós-Venda (Patrícia)',
            'Rafaela Lima (Back Office)',
            iso(-24),
            JSON.stringify(demo1Timeline),
            iso(-28),
            iso(-2)
        ]);

        // CENÁRIO 2: Seladora em L Automática BF650 (Formulário Oficial ASS, BF, BSF e FQL) -> Na Etapa 3 (Fernanda)
        const demo2Checklist = buildDemoAnswersForOfficialTemplate(tplBf, [
            { re: /NOME\s*\/\s*TIPO\s+DE\s+PRODUTO/i, value: 'Frascos químicos em bandeja 320x220x160mm' },
            { re: /TENS[ÃA]O/i, value: '380V Trifásico' },
            { re: /AR\s+COMPRIMIDO\s+DISPON[ÍI]VEL/i, value: 'Sim' },
            { re: /PRESS[ÃA]O/i, value: '8 bar estabilizado' }
        ]);
        const demo2Timeline = [
            {
                at: iso(-18),
                actor: 'Beatriz Ribeiro',
                role: 'Comercial',
                type: 'STAGE',
                text: 'Checklist Oficial Digital "Seladora em L Automática (ASS, BF, BSF e FQL)" 100% preenchido sem papel (380V Trifásico + Ar 8 bar confirmados).'
            },
            {
                at: iso(-6),
                actor: 'Rafaela Lima (Simulação)',
                role: 'Back Office',
                type: 'APPROVED',
                text: 'Documentação comercial, CNPJ, proposta 0025825 e 8 seções do Checklist Oficial conferidos. Liberado para Faturamento (Fernanda).'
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
            tplBf,
            JSON.stringify(demo2Checklist),
            'Requer conferência de configuração 380V Trifásico na bancada da oficina antes de embalar.',
            'Rafaela Lima',
            iso(-6),
            JSON.stringify(demo2Timeline),
            iso(-18),
            iso(-5)
        ]);

        // CENÁRIO 3: Fechadora de Caixas FXJ6050 (Formulário Oficial AS, FX-AT, FXJ e SPG) -> Na Etapa 4 (Pós-Venda / Patrícia & Raiane)
        const demo3Checklist = buildDemoAnswersForOfficialTemplate(tplFxj, [
            { re: /TENS[ÃA]O/i, value: '220V Monofásico' }
        ]);
        const demo3Timeline = [
            {
                at: iso(-30),
                actor: 'Beatriz Ribeiro',
                role: 'Comercial',
                type: 'STAGE',
                text: 'Checklist Oficial Digital "Seladora Fechadora de Caixas (AS, FX-AT, FXJ e SPG)" concluído sem restrições (220V Monofásico).'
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
                text: 'NF 0079612 emitida e pagamento confirmado. Estoque (Márcio) segue montagem, plaqueta de N/S e coleta no NEXT ONE; card liberado para Pós-Venda (Patrícia / Raiane).'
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
            tplFxj,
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

        await seedTopPrintMy380Card();
        await seedCompletedArchiveDemo();
    }

    async function seedCompletedArchiveDemo() {
        const now = new Date();
        const iso = (offsetHours) => new Date(now.getTime() + offsetHours * 3600 * 1000).toISOString();
        const tplFrd = 'TPL_SELADORAS_SELADORA_CONTINUA_FR_FRD_FRM_SCI_E_SF';
        await dbRun(`DELETE FROM checklist_test_orders WHERE card_code = 'CHK-PILOTO-004'`);

        const demo4Checklist = buildDemoAnswersForOfficialTemplate(tplFrd, [
            { re: /TENS[ÃA]O/i, value: '220V Monofásico' }
        ]);
        const demo4Timeline = [
            { at: iso(-96), actor: 'Evelyn Silveira', role: 'Comercial', type: 'STAGE', text: 'Checklist Oficial Digital "Seladora Contínua (FR, FRD, FRM, SCI e SF)" 100% validado.' },
            { at: iso(-88), actor: 'Rafaela Lima (Simulação)', role: 'Back Office', type: 'APPROVED', text: 'Validação Pré-NF aprovada.' },
            { at: iso(-76), actor: 'Fernanda (Simulação)', role: 'Financeiro', type: 'APPROVED', text: 'DANFE NF 0079488 anexada, auditada e liberada.' },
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
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 4, 1, ?, 0, 1, ?, ?, ?, ?, 1, ?, ?, ?, 1, 1, ?, ?, ?, ?, 1, 1, 1, ?, ?, 1, ?, ?)`, [
            'CHK-PILOTO-004',
            '0088990',
            '0025710',
            'LATICINIOS SERRA DOURADA LTDA',
            '24.618.440/0001-12',
            'Rodrigo Almeida',
            '(35) 99811-4420',
            'Pouso Alegre / MG',
            'Evelyn Silveira',
            'vendas22@tecfag.com.br',
            4680.00,
            'PIX Confirmado',
            'PAMQSLAU004',
            'Seladora Automática Contínua Inox com Datador - FRD1000',
            1,
            tplFrd,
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
        const vals = Object.values(checklistObj || {}).flat().join(' ').toUpperCase();
        if (/\b380\s*V?\b/.test(vals)) return '380V';
        if (/\b(110|127)\s*V?\b/.test(vals)) return '110V';
        if (/\b220\s*V?\b/.test(vals)) return '220V';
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

    // ==========================================
    // MOTOR DE LEITURA DE PROPOSTA ASSINADA & COMPARADOR ESPELHO (PROPOSTA × PEDIDO DO NEXT)
    // ==========================================
    function parseBrlNumber(val) {
        if (typeof val === 'number') return val;
        const s = String(val || '').trim();
        if (!s) return 0;
        if (s.includes(',') && s.includes('.')) {
            return parseFloat(s.replace(/\./g, '').replace(',', '.')) || 0;
        }
        if (s.includes(',')) {
            return parseFloat(s.replace(',', '.')) || 0;
        }
        return parseFloat(s) || 0;
    }

    function parseCommercialDocDeterministic(rawText, docKind) {
        const text = String(rawText || '');
        const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

        // Número da Proposta ou do Pedido
        let doc_number = '';
        if (docKind === 'PROPOSAL') {
            const pm = text.match(/PROPOSTA(?:\s+COMERCIAL)?(?:\s+N[º°o.]?)?\s*[:#-]?\s*(\d{4,10})/i)
                || text.match(/OR[ÇC]AMENTO(?:\s+N[º°o.]?)?\s*[:#-]?\s*(\d{4,10})/i);
            if (pm) doc_number = pm[1].padStart(6, '0');
        } else {
            const om = text.match(/PEDIDO(?:\s+DE\s+VENDA)?(?:\s+N[º°o.]?)?\s*[:#-]?\s*(\d{4,10})/i);
            if (om) doc_number = om[1].padStart(6, '0');
        }

        // Cliente & CNPJ/CPF (ignorando linhas da própria Tecfag)
        let client_cnpj = '';
        for (const line of lines) {
            if (/TECFAG|EMITENTE|FORNECEDOR\s*:\s*TECFAG/i.test(line)) continue;
            const m = line.match(/\b(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{3}\.\d{3}\.\d{3}-\d{2})\b/);
            if (m) {
                client_cnpj = formatCnpjCpf(m[1]);
                break;
            }
        }

        let client_name = '';
        const clientMatch = text.match(/(?:CLIENTE|RAZ[ÃA]O\s+SOCIAL|DESTINAT[ÁA]RIO|EMPRESA)\s*[:.-]\s*([^\n\r]{3,90})/i);
        if (clientMatch) {
            client_name = clientMatch[1].replace(/\s+CNPJ.*$/i, '').trim();
        }

        // Valor Total R$
        let total_value_brl = 0;
        const totalRegex = /(?:VALOR\s+TOTAL|TOTAL\s+GERAL|TOTAL\s+DO\s+PEDIDO|TOTAL\s+DA\s+PROPOSTA|TOTAL\s+L[ÍI]QUIDO)[^0-9R$\n]{0,30}(?:R\$\s*)?([\d.]+,\d{2})/gi;
        let tm;
        while ((tm = totalRegex.exec(text)) !== null) {
            const v = parseBrlNumber(tm[1]);
            if (v > total_value_brl) total_value_brl = v;
        }
        if (!total_value_brl) {
            const anyBrl = text.match(/R\$\s*([\d.]+,\d{2})/g) || [];
            for (const b of anyBrl) {
                const v = parseBrlNumber(b.replace(/R\$\s*/i, ''));
                if (v > total_value_brl) total_value_brl = v;
            }
        }

        // Condição de Pagamento
        let payment_condition = '';
        const condMatch = text.match(/(?:CONDI[ÇC][ÃA]O\s+DE\s+PAGAMENTO|PARCELAMENTO|PRAZO\s+DE\s+PAGAMENTO|VENCIMENTOS?)\s*[:.-]\s*([^\n\r]{3,120})/i);
        if (condMatch) {
            payment_condition = condMatch[1].trim();
        } else {
            const inlineCond = text.match(/\b(\d{1,3}%\s*(?:de\s*)?(?:sinal|entrada)[^\n\r]{0,75}|\d{2}\/\d{2}(?:\/\d{2,3})+\s*(?:dias|ddl)?|\d+\s*x\s*(?:de\s*)?[^\n\r]{0,50}|[àa]\s*vista)\b/i);
            if (inlineCond) payment_condition = inlineCond[1].trim();
        }

        // Forma de Pagamento
        let payment_method = '';
        const formMatch = text.match(/FORMA\s+DE\s+PAGAMENTO\s*[:.-]\s*([^\n\r]{2,80})/i);
        if (formMatch) {
            payment_method = formMatch[1].trim();
        } else {
            const methods = [];
            if (/\bPIX\b/i.test(text)) methods.push('PIX');
            if (/\bBOLETO\b/i.test(text)) methods.push('Boleto');
            if (/\bCART[ÃA]O\b/i.test(text)) methods.push('Cartão');
            if (/\b(?:TED|TRANSFER[ÊE]NCIA|DEP[ÓO]SITO)\b/i.test(text)) methods.push('Transferência');
            if (/\b(?:FINAME|BNDES|LEASING|FINANCIAMENTO)\b/i.test(text)) methods.push('Financiamento');
            payment_method = methods.join(' + ');
        }

        // Frete (CIF vs FOB)
        let freight_type = '';
        const frMatch = text.match(/FRETE\s*[:.-]?\s*([^\n\r]{2,60})/i);
        if (frMatch) {
            if (/\bCIF\b|EMITENTE|INCLUSO|TECFAG/i.test(frMatch[1])) freight_type = 'CIF';
            else if (/\bFOB\b|DESTINAT|CLIENTE|RETIRA/i.test(frMatch[1])) freight_type = 'FOB';
        }
        if (!freight_type) {
            if (/\bFRETE\s+CIF\b|\(CIF\)/i.test(text)) freight_type = 'CIF';
            else if (/\bFRETE\s+FOB\b|\(FOB\)/i.test(text)) freight_type = 'FOB';
        }

        // Indício de Assinatura (para Proposta)
        const has_signature = /(?:ASSINADO\s+DIGITALMENTE|DOCUSIGN|CLICKSIGN|AUTENTIQUE|D4SIGN|ICP-BRASIL|ASSINATURA\s+DO\s+CLIENTE|ACEITE\s+CONFIRMADO|DE\s+ACORDO)/i.test(text);

        // Itens / SKUs do catálogo
        const catalog = getCatalogProducts();
        const skuList = [...new Set((text.toUpperCase().match(/\bPA(?:MQ|AC|PC)[A-Z0-9]{4,10}\b/g) || []))];
        const items = skuList.map((sku) => {
            const catProd = catalog.find((p) => String(p.sku || '').toUpperCase() === sku);
            const qtyMatch = text.match(new RegExp(`(\\d+)\\s*(?:UN|X|PC|PÇ)?\\s*[-–:]?\\s*${sku}`, 'i'))
                || text.match(new RegExp(`${sku}[^\\n\\r]{0,60}?\\b(\\d+)\\s*(?:UN|PC)\\b`, 'i'));
            return {
                sku,
                description: catProd ? catProd.name : sku,
                qty: qtyMatch ? (parseInt(qtyMatch[1], 10) || 1) : 1,
                unit_price: 0,
                total_price: 0
            };
        });

        return {
            source: 'DETERMINISTIC',
            doc_kind: docKind,
            doc_number,
            client_name,
            client_cnpj,
            client_contact: '',
            seller_name: '',
            total_value_brl,
            payment_condition,
            payment_method,
            freight_type,
            freight_value_brl: 0,
            has_signature,
            signature_details: has_signature ? 'Assinatura/aceite textual identificado no documento' : '',
            items
        };
    }

    async function extractCommercialDocWithGemini(buffer, rawTextHint, docKind) {
        const apiKey = (process.env.GEMINI_API_KEY || '').trim();
        if (!apiKey) return null;
        try {
            const modelName = process.env.GEMINI_MODEL || 'gemini-flash-latest';
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
            const label = docKind === 'PROPOSAL' ? 'Proposta Comercial da Tecfag (assinada/aprovada pelo cliente)' : 'Pedido de Venda do ERP Next da Tecfag';
            const prompt = `Analise este documento comercial (${label}) e extraia um JSON ESTRITO com os campos abaixo. Atenção: NÃO coloque os dados da própria Tecfag como cliente — extraia os dados do CLIENTE COMPRADOR:
{
  "doc_number": "número da proposta ou pedido (ex: 0025890 ou 0088871)",
  "client_name": "Razão Social ou Nome do Cliente Comprador",
  "client_cnpj": "CNPJ ou CPF do Cliente formatado",
  "client_contact": "Nome e telefone/e-mail do contato no cliente (se constar)",
  "seller_name": "Nome do vendedor/consultor Tecfag (se constar)",
  "total_value_brl": 0.00,
  "discount_brl": 0.00,
  "payment_condition": "resumo fiel da condição/parcelas/prazos de pagamento (ex: 30% entrada + 30/60/90 dias)",
  "payment_method": "forma de pagamento (ex: PIX, Boleto, Cartão, Transferência)",
  "freight_type": "CIF ou FOB (ou vazio se não informado)",
  "freight_value_brl": 0.00,
  "has_signature": true,
  "signature_details": "descreva se há assinatura manuscrita, rubrica, carimbo ou certificado digital (Clicksign/DocuSign/Gov.br/etc), ou 'Sem assinatura visível'",
  "items": [
    { "sku": "código SKU ex: PAMQLQAU003", "description": "nome da máquina/item", "qty": 1, "unit_price": 0.00, "total_price": 0.00 }
  ]
}`;
            const parts = [{ text: prompt }];
            const isPdf = buffer && buffer.slice(0, 5).toString('utf8') === '%PDF-';
            if (isPdf && buffer.length < 9 * 1024 * 1024) {
                parts.push({
                    inlineData: {
                        mimeType: 'application/pdf',
                        data: buffer.toString('base64')
                    }
                });
            } else {
                parts.push({ text: `Conteúdo do documento:\n${String(rawTextHint || buffer.toString('utf8')).slice(0, 22000)}` });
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
            return JSON.parse(rawJson.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
        } catch (err) {
            console.error('[CHECKLIST DOC AI] Falha opcional Gemini:', err.message);
            return null;
        }
    }

    async function extractCommercialDocData(buffer, originalName, docKind) {
        let rawText = '';
        const isPdf = buffer && buffer.slice(0, 5).toString('utf8') === '%PDF-';
        if (isPdf && pdfParse) {
            try {
                const parsed = await pdfParse(buffer);
                rawText = (parsed && parsed.text) ? parsed.text : '';
            } catch (e) {}
        }
        if (!rawText && !isPdf) {
            rawText = buffer.toString('utf8');
        }

        const det = parseCommercialDocDeterministic(rawText, docKind);
        const ai = await extractCommercialDocWithGemini(buffer, rawText, docKind);
        if (!ai) return det;

        return {
            source: 'HYBRID_AI',
            doc_kind: docKind,
            doc_number: String(ai.doc_number || det.doc_number || '').trim(),
            client_name: String(ai.client_name || det.client_name || '').trim(),
            client_cnpj: formatCnpjCpf(ai.client_cnpj || det.client_cnpj),
            client_contact: String(ai.client_contact || det.client_contact || '').trim(),
            seller_name: String(ai.seller_name || det.seller_name || '').trim(),
            total_value_brl: parseBrlNumber(ai.total_value_brl) || det.total_value_brl || 0,
            discount_brl: parseBrlNumber(ai.discount_brl) || 0,
            payment_condition: String(ai.payment_condition || det.payment_condition || '').trim(),
            payment_method: String(ai.payment_method || det.payment_method || '').trim(),
            freight_type: String(ai.freight_type || det.freight_type || '').toUpperCase().trim(),
            freight_value_brl: parseBrlNumber(ai.freight_value_brl) || 0,
            has_signature: ai.has_signature !== undefined ? !!ai.has_signature : det.has_signature,
            signature_details: String(ai.signature_details || det.signature_details || '').trim(),
            items: (Array.isArray(ai.items) && ai.items.length > 0) ? ai.items : det.items
        };
    }

    function normalizeTermsTokens(str) {
        return String(str || '')
            .toLowerCase()
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9/%]+/g, ' ')
            .trim();
    }

    async function compareWithGeminiDualPdf(proposalBuffer, salesOrderBuffer) {
        const apiKey = (process.env.GEMINI_API_KEY || '').trim();
        if (!apiKey || !proposalBuffer || !salesOrderBuffer) return null;
        const isPropPdf = proposalBuffer.slice(0, 5).toString('utf8') === '%PDF-';
        const isOrdPdf = salesOrderBuffer.slice(0, 5).toString('utf8') === '%PDF-';
        if (!isPropPdf || !isOrdPdf) return null;
        if (proposalBuffer.length + salesOrderBuffer.length > 14 * 1024 * 1024) return null;

        try {
            const modelName = process.env.GEMINI_MODEL || 'gemini-flash-latest';
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
            const prompt = `Você é Auditor Financeiro de Faturamento da Tecfag. Compare rigorosamente o DOCUMENTO 1 (Proposta Comercial Assinada pelo Cliente) com o DOCUMENTO 2 (Pedido de Venda gerado no ERP Next).
O Pedido de Venda DEVE ser um espelho fiel da Proposta Comercial. Observe que datas de vencimento no Pedido que correspondam exatamente aos prazos em dias da Proposta (ex: 30/60/90 dias) são compatíveis ('OK'), mas quantidade de parcelas diferente, prazos diferentes (ex: 30/60/90 vs 28/56), valores diferentes, forma de pagamento diferente (ex: PIX vs Boleto) ou frete diferente (CIF vs FOB) são 'DIVERGENT'.
Retorne ESTRITAMENTE este JSON:
{
  "rows": [
    { "key": "assinatura", "proposal_value": "...", "order_value": "Ref. Proposta", "status": "OK ou WARN", "note": "..." },
    { "key": "cliente_cnpj", "proposal_value": "...", "order_value": "...", "status": "OK ou DIVERGENT", "note": "..." },
    { "key": "itens_skus", "proposal_value": "...", "order_value": "...", "status": "OK ou DIVERGENT", "note": "..." },
    { "key": "valor_total", "proposal_value": "...", "order_value": "...", "status": "OK ou DIVERGENT", "note": "..." },
    { "key": "condicao_pagamento", "proposal_value": "...", "order_value": "...", "status": "OK ou DIVERGENT", "note": "..." },
    { "key": "forma_pagamento", "proposal_value": "...", "order_value": "...", "status": "OK ou DIVERGENT", "note": "..." },
    { "key": "frete", "proposal_value": "...", "order_value": "...", "status": "OK ou DIVERGENT", "note": "..." }
  ]
}`;
            const resp = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{
                        parts: [
                            { text: prompt },
                            { text: 'DOCUMENTO 1 — PROPOSTA COMERCIAL ASSINADA:' },
                            { inlineData: { mimeType: 'application/pdf', data: proposalBuffer.toString('base64') } },
                            { text: 'DOCUMENTO 2 — PEDIDO DE VENDA DO NEXT:' },
                            { inlineData: { mimeType: 'application/pdf', data: salesOrderBuffer.toString('base64') } }
                        ]
                    }],
                    generationConfig: { responseMimeType: 'application/json' }
                })
            });
            if (!resp.ok) return null;
            const data = await resp.json();
            const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
            if (!rawJson) return null;
            return JSON.parse(rawJson.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
        } catch (err) {
            return null;
        }
    }

    async function compareProposalVsSalesOrder({ order, proposalData, salesOrderData, proposalBuffer, salesOrderBuffer }) {
        // Se não existe proposta extraída ainda, usa os dados comerciais preenchidos no próprio card como baseline
        const prop = proposalData || {
            doc_number: order.proposta_next || '',
            client_name: order.client_name || '',
            client_cnpj: order.client_cnpj || '',
            total_value_brl: Number(order.order_value_brl) || 0,
            payment_condition: order.payment_terms || '',
            payment_method: order.payment_terms || '',
            freight_type: '',
            has_signature: !!order.has_proposal_file,
            signature_details: order.has_proposal_file ? 'Arquivo de proposta anexado' : 'Proposta PDF ainda não anexada (comparando com dados do card)',
            items: [{ sku: order.machine_sku || '', description: order.machine_name || '', qty: order.machine_qty || 1 }]
        };
        const ord = salesOrderData || {};

        const ROW_LABELS = {
            assinatura: '1. Assinatura / Aceite na Proposta',
            cliente_cnpj: '2. Cliente & CNPJ / CPF',
            itens_skus: '3. Equipamentos, SKUs & Quantidade',
            valor_total: '4. Preço, Descontos & Valor Total',
            condicao_pagamento: '5. Condição de Pagamento / Parcelas',
            forma_pagamento: '6. Forma de Pagamento',
            frete: '7. Frete (CIF / FOB)'
        };

        // Comparação determinística precisa (base matemática e textual)
        const propCnpj = digitsOnly(prop.client_cnpj || order.client_cnpj);
        const ordCnpj = digitsOnly(ord.client_cnpj);
        let cnpjStatus = 'OK';
        if (!propCnpj || !ordCnpj) cnpjStatus = 'WARN';
        else if (propCnpj !== ordCnpj) cnpjStatus = 'DIVERGENT';

        const propVal = Number(prop.total_value_brl) || Number(order.order_value_brl) || 0;
        const ordVal = Number(ord.total_value_brl) || 0;
        let valStatus = 'OK';
        if (!propVal || !ordVal) valStatus = 'WARN';
        else if (Math.abs(propVal - ordVal) > 0.05) valStatus = 'DIVERGENT';

        const fmtVal = (v) => v ? v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : 'Não identificado';

        const propItemsSummary = (Array.isArray(prop.items) && prop.items.length > 0)
            ? prop.items.map((i) => `${i.qty || 1}x ${i.sku ? '[' + i.sku + '] ' : ''}${i.description || ''}`).join(' + ')
            : `${order.machine_qty || 1}x ${order.machine_sku ? '[' + order.machine_sku + '] ' : ''}${order.machine_name || ''}`;
        const ordItemsSummary = (Array.isArray(ord.items) && ord.items.length > 0)
            ? ord.items.map((i) => `${i.qty || 1}x ${i.sku ? '[' + i.sku + '] ' : ''}${i.description || ''}`).join(' + ')
            : 'Itens não lidos automaticamente';

        let itemStatus = 'WARN';
        if (Array.isArray(ord.items) && ord.items.length > 0) {
            const propSkus = (Array.isArray(prop.items) ? prop.items : []).map((i) => String(i.sku || '').toUpperCase()).filter(Boolean);
            if (!propSkus.length && order.machine_sku) propSkus.push(String(order.machine_sku).toUpperCase());
            const ordSkus = ord.items.map((i) => String(i.sku || '').toUpperCase()).filter(Boolean);
            const propQty = (Array.isArray(prop.items) && prop.items.length) ? prop.items.reduce((a, b) => a + (Number(b.qty) || 1), 0) : (Number(order.machine_qty) || 1);
            const ordQty = ord.items.reduce((a, b) => a + (Number(b.qty) || 1), 0);

            if (propSkus.length > 0 && ordSkus.length > 0) {
                const allSkusMatch = propSkus.every((s) => ordSkus.includes(s)) && ordSkus.every((s) => propSkus.includes(s));
                itemStatus = (allSkusMatch && propQty === ordQty) ? 'OK' : 'DIVERGENT';
            } else {
                itemStatus = (propQty === ordQty) ? 'OK' : 'DIVERGENT';
            }
        }

        const pCond = String(prop.payment_condition || order.payment_terms || '').trim();
        const oCond = String(ord.payment_condition || '').trim();
        let condStatus = 'WARN';
        if (pCond && oCond) {
            condStatus = (normalizeTermsTokens(pCond) === normalizeTermsTokens(oCond)) ? 'OK' : 'DIVERGENT';
        }

        const pMeth = String(prop.payment_method || '').trim();
        const oMeth = String(ord.payment_method || '').trim();
        let methStatus = 'WARN';
        if (pMeth && oMeth) {
            methStatus = (normalizeTermsTokens(pMeth) === normalizeTermsTokens(oMeth)) ? 'OK' : 'DIVERGENT';
        } else if (!pMeth && !oMeth && condStatus === 'OK') {
            methStatus = 'OK';
        }

        const pFreight = String(prop.freight_type || '').toUpperCase().trim();
        const oFreight = String(ord.freight_type || '').toUpperCase().trim();
        let freightStatus = 'WARN';
        if (pFreight && oFreight) {
            freightStatus = (pFreight === oFreight) ? 'OK' : 'DIVERGENT';
        } else if (!pFreight && !oFreight) {
            freightStatus = 'OK';
        }

        let rows = [
            {
                key: 'assinatura',
                label: ROW_LABELS.assinatura,
                proposal_value: prop.has_signature ? `✅ ${prop.signature_details || 'Assinatura identificada'}` : '⚠️ Sem assinatura detectada automaticamente (conferir PDF)',
                order_value: ord.doc_number ? `Pedido Next Nº ${ord.doc_number}` : 'Pedido de Venda anexado',
                status: prop.has_signature ? 'OK' : 'WARN'
            },
            {
                key: 'cliente_cnpj',
                label: ROW_LABELS.cliente_cnpj,
                proposal_value: [prop.client_cnpj || order.client_cnpj, prop.client_name || order.client_name].filter(Boolean).join(' — ') || 'Não informado',
                order_value: [ord.client_cnpj, ord.client_name].filter(Boolean).join(' — ') || 'Não identificado',
                status: cnpjStatus
            },
            {
                key: 'itens_skus',
                label: ROW_LABELS.itens_skus,
                proposal_value: propItemsSummary,
                order_value: ordItemsSummary,
                status: itemStatus
            },
            {
                key: 'valor_total',
                label: ROW_LABELS.valor_total,
                proposal_value: fmtVal(propVal),
                order_value: fmtVal(ordVal),
                status: valStatus
            },
            {
                key: 'condicao_pagamento',
                label: ROW_LABELS.condicao_pagamento,
                proposal_value: pCond || 'Não informada na proposta',
                order_value: oCond || 'Não identificada no pedido',
                status: condStatus
            },
            {
                key: 'forma_pagamento',
                label: ROW_LABELS.forma_pagamento,
                proposal_value: pMeth || (pCond || 'Conforme condição'),
                order_value: oMeth || (oCond || 'Conforme condição'),
                status: methStatus
            },
            {
                key: 'frete',
                label: ROW_LABELS.frete,
                proposal_value: pFreight || 'Não especificado',
                order_value: oFreight || 'Não especificado',
                status: freightStatus
            }
        ];

        // Se ambos forem PDFs reais e o Gemini estiver ativo, refina semântica de parcelas/vencimentos/frete/assinatura mantendo travas matemáticas de CNPJ e Valor
        const dualAi = await compareWithGeminiDualPdf(proposalBuffer, salesOrderBuffer);
        if (dualAi && Array.isArray(dualAi.rows)) {
            rows = rows.map((baseRow) => {
                const aiRow = dualAi.rows.find((r) => r.key === baseRow.key);
                if (!aiRow) return baseRow;
                // Para CNPJ e Valor Total, se a matemática determinística já provou DIVERGENT ou OK, respeitamos a matemática
                let finalStatus = aiRow.status === 'DIVERGENT' ? 'DIVERGENT' : (aiRow.status === 'OK' ? 'OK' : 'WARN');
                if (baseRow.key === 'cliente_cnpj' && propCnpj && ordCnpj) finalStatus = cnpjStatus;
                if (baseRow.key === 'valor_total' && propVal && ordVal) finalStatus = valStatus;
                return {
                    key: baseRow.key,
                    label: baseRow.label,
                    proposal_value: String(aiRow.proposal_value || baseRow.proposal_value),
                    order_value: String(aiRow.order_value || baseRow.order_value),
                    status: finalStatus,
                    note: String(aiRow.note || '')
                };
            });
        }

        const divergentRows = rows.filter((r) => r.status === 'DIVERGENT');
        const overall_status = divergentRows.length > 0 ? 'DIVERGENT' : 'MIRROR_OK';
        const divergence_summary = divergentRows.map((r) =>
            `${r.label.replace(/^\d+\.\s*/, '')}: [Proposta: ${r.proposal_value}] × [Pedido Next: ${r.order_value}]`
        ).join(' | ');

        return {
            audited_at: new Date().toISOString(),
            has_proposal_pdf: !!order.has_proposal_file,
            overall_status,
            divergent_count: divergentRows.length,
            divergence_summary,
            rows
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

    const USER_ALIAS_GROUPS = [
        ['contato@tecfag.com.br', 'vendas6', 'vendas6@tecfag.com.br', 'patricia', 'patrícia'],
        ['assistencia@tecfag.com.br', 'raiane', 'assistencia'],
        ['apoiocomercial3@tecfag.com.br', 'rafaela', 'apoiocomercial3'],
        ['financeiro3@tecfag.com.br', 'fernanda', 'financeiro3'],
        ['almoxarifado2@tecfag.com.br', 'marcio', 'márcio', 'almoxarifado2'],
        ['vendas9@tecfag.com.br', 'vendas9', 'vinicius', 'vinícius'],
        ['projetos@grupo.tecfag.com.br', 'fernando', 'projetos']
    ];

    function expandGuestAliases(rawList) {
        const expanded = new Set((rawList || []).map((u) => String(u || '').trim().toLowerCase()).filter(Boolean));
        for (const group of USER_ALIAS_GROUPS) {
            if (group.some((alias) => expanded.has(alias))) {
                group.forEach((alias) => expanded.add(alias));
            }
        }
        return expanded;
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

    async function isGuestUserAuthorized(username) {
        const uname = String(username || '').trim().toLowerCase();
        if (!uname) return false;
        const guests = await getAllowedGuestUsers();
        const expanded = expandGuestAliases(guests);
        return expanded.has(uname);
    }

    async function requirePilotAccess(req, res, next) {
        if (isSuperAdminUser(req.user)) {
            req.isChecklistSuperAdmin = true;
            return next();
        }
        const uname = String((req.user && req.user.username) || '').trim().toLowerCase();
        if (await isGuestUserAuthorized(uname)) {
            req.isChecklistSuperAdmin = false;
            return next();
        }
        return res.status(403).json({
            error: 'Ambiente Piloto em fase de testes restrito ao Administrador (Gilson) e convidados autorizados.'
        });
    }

    function hydrateOrderRow(row) {
        let checklist = {};
        let timeline = [];
        let danfe_audit = null;
        let proposal_extracted = null;
        let sales_order_extracted = null;
        let mirror_audit = null;
        try { checklist = JSON.parse(row.checklist_json || '{}'); } catch (e) { checklist = {}; }
        try { timeline = JSON.parse(row.timeline_json || '[]'); } catch (e) { timeline = []; }
        try {
            const parsedAudit = JSON.parse(row.danfe_audit_json || '{}');
            if (parsedAudit && parsedAudit.audited_at) danfe_audit = parsedAudit;
        } catch (e) { danfe_audit = null; }
        try {
            const pe = JSON.parse(row.proposal_extracted_json || '{}');
            if (pe && (pe.doc_number || pe.client_cnpj || pe.total_value_brl || pe.source)) proposal_extracted = pe;
        } catch (e) { proposal_extracted = null; }
        try {
            const so = JSON.parse(row.sales_order_extracted_json || '{}');
            if (so && (so.doc_number || so.client_cnpj || so.total_value_brl || so.source)) sales_order_extracted = so;
        } catch (e) { sales_order_extracted = null; }
        try {
            const ma = JSON.parse(row.mirror_audit_json || '{}');
            if (ma && ma.audited_at) mirror_audit = ma;
        } catch (e) { mirror_audit = null; }

        const resolvedProfId = resolveOfficialProfileId(row.checklist_profile);
        const health = evaluateChecklistHealth(resolvedProfId, checklist, !!row.is_repeat_purchase);
        return {
            ...row,
            checklist_profile: resolvedProfId,
            is_repeat_purchase: row.is_repeat_purchase ? 1 : 0,
            checklist,
            timeline,
            danfe_audit,
            proposal_extracted,
            sales_order_extracted,
            mirror_audit,
            has_proposal_file: !!String(row.proposal_filename || '').trim(),
            has_sales_order_file: !!String(row.sales_order_filename || '').trim(),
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

    app.get('/checklist-pedidos/guia', (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.sendFile(path.join(__dirname, 'guia-teste-checklist.html'));
    });

    app.get('/checklist-pedidos/guia.pdf', (req, res) => {
        const pdfPath = path.join(__dirname, 'Guia_Passo_a_Passo_Checklist_Pedidos_Tecfag.pdf');
        if (!fs.existsSync(pdfPath)) {
            return res.status(404).send('PDF do guia não encontrado.');
        }
        const disposition = String(req.query.download || '') === '1' ? 'attachment' : 'inline';
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `${disposition}; filename="Guia_Passo_a_Passo_Checklist_Pedidos_Tecfag.pdf"`);
        res.sendFile(pdfPath);
    });

    app.get('/api/order-checklist-test/badge-summary', authenticateToken, async (req, res) => {
        try {
            if (!isSuperAdminUser(req.user)) {
                const uname = String((req.user && req.user.username) || '').trim().toLowerCase();
                if (!(await isGuestUserAuthorized(uname))) {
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
                in_dispatch_or_start: active.filter((o) => o.stage >= 4 && o.is_blocked === 0).length,
                completed: orders.filter((o) => o.is_completed === 1).length
            };

            res.json({
                user: {
                    username: req.user.username,
                    role: req.user.role,
                    isSuperAdmin: !!req.isChecklistSuperAdmin
                },
                stages: STAGES,
                categories: OFFICIAL_CATEGORIES,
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
                ...detectProfileFromProduct(p.sku, p.name, p.group, p.vendorCode)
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
                    ...detectProfileFromProduct(p.sku, p.name, p.group, p.vendorCode)
                });
                if (matches.length >= 35) break;
            }
        }
        res.json({ items: matches });
    });

    // LEITURA INSTANTÂNEA DA PROPOSTA ASSINADA NO MODAL "NOVA VENDA" (ZERO DIGITAÇÃO PRO VENDEDOR)
    app.post('/api/order-checklist-test/parse-proposal-intake', authenticateToken, requirePilotAccess, danfeUpload.single('proposal_file'), async (req, res) => {
        try {
            if (!req.file || !req.file.buffer) {
                return res.status(400).json({ error: 'Anexe o arquivo PDF da Proposta Comercial Assinada.' });
            }
            const origName = String(req.file.originalname || 'proposta_assinada.pdf');
            const ext = path.extname(origName).toLowerCase() || '.pdf';
            const stagedFilename = `intake_proposal_${Date.now()}_${Math.floor(Math.random() * 9999)}${ext}`;
            fs.writeFileSync(path.join(DANFE_DIR, stagedFilename), req.file.buffer);

            const extracted = await extractCommercialDocData(req.file.buffer, origName, 'PROPOSAL');

            // Tenta identificar a máquina principal no catálogo oficial
            const catalog = getCatalogProducts();
            let matchedProduct = null;
            if (Array.isArray(extracted.items) && extracted.items.length > 0) {
                const firstItem = extracted.items[0];
                const skuUp = String(firstItem.sku || '').toUpperCase().trim();
                if (skuUp) {
                    matchedProduct = catalog.find((p) => String(p.sku || '').toUpperCase() === skuUp) || null;
                }
                if (!matchedProduct && firstItem.description) {
                    const descCompact = String(firstItem.description).toUpperCase().replace(/[^A-Z0-9]/g, '');
                    matchedProduct = catalog.find((p) => {
                        const pCode = String(p.vendorCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
                        return pCode.length >= 4 && descCompact.includes(pCode);
                    }) || null;
                }
            }

            const firstIt = (Array.isArray(extracted.items) && extracted.items[0]) || {};
            const finalSku = (matchedProduct && matchedProduct.sku) || firstIt.sku || '';
            const finalMachineName = (matchedProduct && matchedProduct.name) || firstIt.description || '';
            const profileInfo = detectProfileFromProduct(finalSku, finalMachineName, matchedProduct ? matchedProduct.group : '', matchedProduct ? matchedProduct.vendorCode : '');

            res.json({
                ok: true,
                staged_proposal_filename: stagedFilename,
                proposal_original_name: origName,
                extracted,
                suggested: {
                    proposta_next: extracted.doc_number || '',
                    client_name: extracted.client_name || '',
                    client_cnpj: extracted.client_cnpj || '',
                    client_contact: extracted.client_contact || '',
                    seller_name: extracted.seller_name || '',
                    order_value_brl: extracted.total_value_brl || 0,
                    payment_terms: [extracted.payment_condition, extracted.payment_method, extracted.freight_type ? 'Frete ' + extracted.freight_type : ''].filter(Boolean).join(' • '),
                    machine_sku: finalSku,
                    machine_name: finalMachineName,
                    machine_qty: Number(firstIt.qty) || 1,
                    checklist_profile: profileInfo.profileId,
                    isSparePart: profileInfo.isSparePart
                }
            });
        } catch (err) {
            console.error('[CHECKLIST TESTE] Erro em parse-proposal-intake:', err);
            res.status(500).json({ error: 'Erro ao ler Proposta Comercial.' });
        }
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
            const profileId = resolveOfficialProfileId(CHECKLIST_PROFILES[b.checklist_profile] ? b.checklist_profile : detected.profileId);
            const isRepeat = b.is_repeat_purchase ? 1 : 0;
            const checklistObj = (b.checklist && typeof b.checklist === 'object') ? b.checklist : {};
            const actorName = String(b.actor_label || req.user.username || 'Admin').trim();

            let propFilename = '';
            let propOrigName = '';
            let propExtractedJson = '{}';
            if (b.staged_proposal_filename) {
                const candidate = path.basename(String(b.staged_proposal_filename));
                if (fs.existsSync(path.join(DANFE_DIR, candidate))) {
                    propFilename = candidate;
                    propOrigName = String(b.proposal_original_name || 'Proposta_Assinada.pdf').trim();
                    if (b.proposal_extracted && typeof b.proposal_extracted === 'object') {
                        propExtractedJson = JSON.stringify(b.proposal_extracted);
                    }
                }
            }

            const timeline = [
                {
                    at: nowIso,
                    actor: actorName,
                    role: String(b.simulated_role || 'Comercial'),
                    type: 'CREATED',
                    text: `Card ${cardCode} criado na Etapa 1 (${machineName}${b.machine_sku ? ' • ' + b.machine_sku : ''})${isRepeat ? ' [🔄 Modo Recompra]' : ''}${propFilename ? ' com Proposta Comercial Assinada anexada (' + propOrigName + ')' : ''}.`
                }
            ];

            const result = await dbRun(`INSERT INTO checklist_test_orders (
                card_code, erp_order_number, proposta_next, client_name, client_cnpj,
                client_contact_name, client_contact_phone, client_city_uf,
                seller_name, seller_email, order_value_brl, payment_terms,
                machine_sku, machine_name, machine_qty, checklist_profile, is_repeat_purchase, checklist_json, checklist_notes,
                proposal_filename, proposal_original_name, proposal_extracted_json,
                requires_workshop_sat, stage, is_completed, is_blocked,
                timeline_json, is_demo, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?, 0, ?, ?)`, [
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
                isRepeat,
                JSON.stringify(checklistObj),
                String(b.checklist_notes || '').trim(),
                propFilename,
                propOrigName,
                propExtractedJson,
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
            const profileId = resolveOfficialProfileId(CHECKLIST_PROFILES[b.checklist_profile] ? b.checklist_profile : existing.checklist_profile);
            const isRepeat = b.is_repeat_purchase !== undefined ? (b.is_repeat_purchase ? 1 : 0) : (existing.is_repeat_purchase ? 1 : 0);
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
                is_repeat_purchase = ?,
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
                mirror_override_justification = ?,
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
                isRepeat,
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
                b.mirror_override_justification !== undefined ? String(b.mirror_override_justification).trim() : (existing.mirror_override_justification || ''),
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
            // TRAVA ETAPA 3 -> ETAPA 4 (Financeiro -> Pós-Venda; Estoque opera 100% no NEXT ONE)
            else if (order.stage === 3) {
                if (order.mirror_audit && order.mirror_audit.overall_status === 'DIVERGENT') {
                    const mJust = String(order.mirror_override_justification || '').trim();
                    if (mJust.length < 6) {
                        return res.status(400).json({
                            error: 'ESPELHO PROPOSTA × PEDIDO REPROVADO: Há divergência entre a Proposta Comercial Assinada e o Pedido de Venda do Next. Clique em "🚨 Travar & Devolver Divergência" para correção do Pedido ou registre justificativa formal aprovada.'
                        });
                    }
                }
                if (!String(order.nf_number || '').trim()) {
                    return res.status(400).json({
                        error: 'Anexe a DANFE (PDF/XML) ou informe o Número da Nota Fiscal emitida antes de concluir o Faturamento.'
                    });
                }
                if (order.danfe_audit && order.danfe_audit.requires_justification) {
                    const just = String(order.danfe_mismatch_justification || '').trim();
                    if (just.length < 6) {
                        return res.status(400).json({
                            error: 'AUDITORIA DA DANFE: Há uma divergência detectada entre a Nota Fiscal e o Card (CNPJ, SKU ou Voltagem). Substitua pela DANFE correta ou registre a justificativa autorizada (ex: Faturamento via Leasing / Filial) antes de liberar.'
                        });
                    }
                }
                if (!order.payment_cleared) {
                    return res.status(400).json({
                        error: 'Confirme a liberação financeira / condição de pagamento validada antes de concluir a Etapa 3.'
                    });
                }
                nextStage = 4;
                extraSql = ', finance_approved_by = ?, finance_approved_at = ?';
                extraParams.push(actor, nowIso);
                milestoneText = `✅ FATURAMENTO & ESPELHO LIBERADOS: NF ${order.nf_number}${order.has_danfe_file ? ' (DANFE anexada e auditada)' : ''} emitida! Estoque (Márcio) segue montagem, plaqueta de N/S e coleta no NEXT ONE; card enviado para a Etapa 4 — Pós-Venda (Patrícia / Raiane).${order.danfe_mismatch_justification ? ' Justificativa registrada: ' + order.danfe_mismatch_justification : ''}`;
            }
            // TRAVA ETAPA 4 -> CONCLUÍDO & ARQUIVADO AUTOMATICAMENTE NO HISTÓRICO (Pós-Venda)
            else if (order.stage >= 4) {
                if (!order.delivery_confirmed || !order.startup_completed) {
                    return res.status(400).json({
                        error: 'Confirme a Entrega no Cliente e a conclusão da Orientação / Start Técnico para encerrar o fluxo.'
                    });
                }
                nextStage = 4;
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

            const targetStage = Math.max(1, Math.min(4, parseInt(b.target_stage, 10) || (raw.stage - 1)));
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

    // UPLOAD DA PROPOSTA COMERCIAL ASSINADA (ETAPA 1 VENDEDOR — OU SUBSTITUIÇÃO)
    app.post('/api/order-checklist-test/orders/:id/upload-proposal', authenticateToken, requirePilotAccess, danfeUpload.single('proposal_file'), async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw) return res.status(404).json({ error: 'Card não encontrado.' });
            if (!req.file || !req.file.buffer) {
                return res.status(400).json({ error: 'Selecione o PDF da Proposta Comercial Assinada pelo cliente.' });
            }

            const origName = String(req.file.originalname || 'proposta_assinada.pdf');
            const ext = path.extname(origName).toLowerCase() || '.pdf';
            const safeCode = String(raw.card_code || `order_${id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
            const storedFilename = `${safeCode}_proposal_${Date.now()}${ext}`;
            if (raw.proposal_filename) {
                const oldP = path.join(DANFE_DIR, path.basename(raw.proposal_filename));
                if (fs.existsSync(oldP)) { try { fs.unlinkSync(oldP); } catch (e) {} }
            }
            fs.writeFileSync(path.join(DANFE_DIR, storedFilename), req.file.buffer);

            const extracted = await extractCommercialDocData(req.file.buffer, origName, 'PROPOSAL');
            const nowIso = new Date().toISOString();
            const actor = String((req.body && req.body.actor_label) || req.user.username || 'Comercial');
            const simRole = String((req.body && req.body.simulated_role) || 'Comercial');

            const hydrated = hydrateOrderRow({ ...raw, proposal_filename: storedFilename });
            let mirrorAuditJson = raw.mirror_audit_json || '{}';

            // Se já houver Pedido do Next anexado na Etapa 3, recalcula o comparativo espelho na hora!
            if (raw.sales_order_filename) {
                const soPath = path.join(DANFE_DIR, path.basename(raw.sales_order_filename));
                const soBuf = fs.existsSync(soPath) ? fs.readFileSync(soPath) : null;
                let soData = null;
                try { soData = JSON.parse(raw.sales_order_extracted_json || '{}'); } catch (e) {}
                const mirror = await compareProposalVsSalesOrder({
                    order: hydrated,
                    proposalData: extracted,
                    salesOrderData: soData,
                    proposalBuffer: req.file.buffer,
                    salesOrderBuffer: soBuf
                });
                mirrorAuditJson = JSON.stringify(mirror);
            }

            const timeline = Array.isArray(hydrated.timeline) ? hydrated.timeline : [];
            timeline.push({
                at: nowIso,
                actor,
                role: simRole,
                type: 'UPDATED',
                text: `📄 PROPOSTA COMERCIAL ASSINADA ANEXADA (${origName})${extracted.doc_number ? ' • Proposta Nº ' + extracted.doc_number : ''}${extracted.total_value_brl ? ' • Total R$ ' + extracted.total_value_brl.toFixed(2) : ''}.`
            });

            const autoTerms = [extracted.payment_condition, extracted.payment_method, extracted.freight_type ? 'Frete ' + extracted.freight_type : ''].filter(Boolean).join(' • ');
            await dbRun(`UPDATE checklist_test_orders SET
                proposta_next = COALESCE(NULLIF(proposta_next, ''), ?),
                client_cnpj = COALESCE(NULLIF(client_cnpj, ''), ?),
                order_value_brl = CASE WHEN order_value_brl > 0 THEN order_value_brl ELSE ? END,
                payment_terms = COALESCE(NULLIF(payment_terms, ''), ?),
                proposal_filename = ?,
                proposal_original_name = ?,
                proposal_extracted_json = ?,
                mirror_audit_json = ?,
                timeline_json = ?,
                updated_at = ?
            WHERE id = ?`, [
                extracted.doc_number || '',
                extracted.client_cnpj || '',
                Number(extracted.total_value_brl) || 0,
                autoTerms,
                storedFilename,
                origName,
                JSON.stringify(extracted),
                mirrorAuditJson,
                JSON.stringify(timeline),
                nowIso,
                id
            ]);

            const updated = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            res.json({ ok: true, extracted, order: hydrateOrderRow(updated) });
        } catch (err) {
            console.error('[CHECKLIST TESTE] Erro em upload-proposal:', err);
            res.status(500).json({ error: 'Erro ao processar Proposta Comercial.' });
        }
    });

    // UPLOAD DO PEDIDO DE VENDA DO NEXT NA ETAPA 3 (FERNANDA) + COMPARAÇÃO ESPELHO AUTOMÁTICA
    app.post('/api/order-checklist-test/orders/:id/upload-sales-order', authenticateToken, requirePilotAccess, danfeUpload.single('sales_order_file'), async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw) return res.status(404).json({ error: 'Card não encontrado.' });
            if (!req.file || !req.file.buffer) {
                return res.status(400).json({ error: 'Selecione o PDF do Pedido de Venda salvo do Next.' });
            }

            const origName = String(req.file.originalname || 'pedido_next.pdf');
            const ext = path.extname(origName).toLowerCase() || '.pdf';
            const safeCode = String(raw.card_code || `order_${id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
            const storedFilename = `${safeCode}_sales_order_${Date.now()}${ext}`;
            if (raw.sales_order_filename) {
                const oldS = path.join(DANFE_DIR, path.basename(raw.sales_order_filename));
                if (fs.existsSync(oldS)) { try { fs.unlinkSync(oldS); } catch (e) {} }
            }
            fs.writeFileSync(path.join(DANFE_DIR, storedFilename), req.file.buffer);

            const salesOrderData = await extractCommercialDocData(req.file.buffer, origName, 'SALES_ORDER');
            const hydrated = hydrateOrderRow(raw);

            let propBuf = null;
            if (raw.proposal_filename) {
                const pPath = path.join(DANFE_DIR, path.basename(raw.proposal_filename));
                if (fs.existsSync(pPath)) propBuf = fs.readFileSync(pPath);
            }

            const mirror = await compareProposalVsSalesOrder({
                order: hydrated,
                proposalData: hydrated.proposal_extracted,
                salesOrderData,
                proposalBuffer: propBuf,
                salesOrderBuffer: req.file.buffer
            });

            const nowIso = new Date().toISOString();
            const actor = String((req.body && req.body.actor_label) || req.user.username || 'Fernanda');
            const simRole = String((req.body && req.body.simulated_role) || 'Financeiro');

            const timeline = Array.isArray(hydrated.timeline) ? hydrated.timeline : [];
            timeline.push({
                at: nowIso,
                actor,
                role: simRole,
                type: mirror.overall_status === 'DIVERGENT' ? 'RETURNED' : 'APPROVED',
                text: mirror.overall_status === 'DIVERGENT'
                    ? `📑 PEDIDO DO NEXT ANEXADO (${origName}) — 🔴 DIVERGÊNCIA DETECTADA NO ESPELHO C/ A PROPOSTA: ${mirror.divergence_summary}`
                    : `📑 PEDIDO DO NEXT ANEXADO (${origName}) — 🟢 100% ESPELHO CONFIRMADO COM A PROPOSTA COMERCIAL!`
            });

            await dbRun(`UPDATE checklist_test_orders SET
                erp_order_number = COALESCE(NULLIF(erp_order_number, ''), ?),
                sales_order_filename = ?,
                sales_order_original_name = ?,
                sales_order_extracted_json = ?,
                mirror_audit_json = ?,
                mirror_override_justification = '',
                timeline_json = ?,
                updated_at = ?
            WHERE id = ?`, [
                salesOrderData.doc_number || '',
                storedFilename,
                origName,
                JSON.stringify(salesOrderData),
                JSON.stringify(mirror),
                JSON.stringify(timeline),
                nowIso,
                id
            ]);

            const updated = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            res.json({
                ok: true,
                sales_order_extracted: salesOrderData,
                mirror_audit: mirror,
                order: hydrateOrderRow(updated)
            });
        } catch (err) {
            console.error('[CHECKLIST TESTE] Erro em upload-sales-order:', err);
            res.status(500).json({ error: 'Erro ao comparar Pedido de Venda do Next com a Proposta.' });
        }
    });

    // BOTÃO DE 1 CLIQUE DA FERNANDA: TRAVAR E DEVOLVER DIVERGÊNCIA PROPOSTA × PEDIDO DO NEXT
    app.post('/api/order-checklist-test/orders/:id/report-mirror-divergence', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const raw = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw) return res.status(404).json({ error: 'Card não encontrado.' });

            const order = hydrateOrderRow(raw);
            const b = req.body || {};
            const extraNote = String(b.extra_note || '').trim();
            const autoSummary = (order.mirror_audit && order.mirror_audit.divergence_summary)
                ? order.mirror_audit.divergence_summary
                : 'Pedido de Venda do Next divergente da Proposta Comercial assinada pelo cliente.';
            const fullReason = `DIVERGÊNCIA PROPOSTA × PEDIDO NEXT: ${autoSummary}${extraNote ? ' • Obs Financeiro: ' + extraNote : ''}`;
            const actionOwner = `Back Office (Rafaela) + Comercial (${order.seller_name || 'Vendedor'})`;

            const actor = String(b.actor_label || req.user.username || 'Fernanda');
            const simRole = String(b.simulated_role || 'Financeiro');
            const nowIso = new Date().toISOString();

            const timeline = Array.isArray(order.timeline) ? order.timeline : [];
            timeline.push({
                at: nowIso,
                actor,
                role: simRole,
                type: 'BLOCKED',
                category: '📄 Divergência Proposta Assinada × Pedido de Venda',
                text: `🚨 DEVOLVIDO P/ CORREÇÃO DO PEDIDO NO NEXT (Etapa 2): ${fullReason}`
            });

            await dbRun(`UPDATE checklist_test_orders SET
                stage = 2,
                is_blocked = 1,
                block_category = 'DOC_COMERCIAL',
                block_reason = ?,
                block_action_owner = ?,
                blocked_by = ?,
                blocked_at = ?,
                timeline_json = ?,
                updated_at = ?
            WHERE id = ?`, [
                fullReason,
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
            res.status(500).json({ error: 'Erro ao reportar divergência Proposta x Pedido.' });
        }
    });

    // VISUALIZADOR UNIFICADO DE DOCUMENTOS ANEXADOS (PROPOSTA, PEDIDO NEXT, DANFE)
    app.get('/api/order-checklist-test/orders/:id/doc/:docType', authenticateToken, requirePilotAccess, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const docType = String(req.params.docType || '').toLowerCase();
            const raw = await dbGet(`SELECT * FROM checklist_test_orders WHERE id = ?`, [id]);
            if (!raw) return res.status(404).send('Pedido não encontrado.');

            let fname = '';
            let orig = '';
            if (docType === 'proposal') {
                fname = raw.proposal_filename;
                orig = raw.proposal_original_name;
            } else if (docType === 'sales-order') {
                fname = raw.sales_order_filename;
                orig = raw.sales_order_original_name;
            } else {
                fname = raw.danfe_filename;
                orig = raw.danfe_original_name;
            }

            if (!fname) return res.status(404).send('Documento não anexado neste pedido.');
            const filePath = path.join(DANFE_DIR, path.basename(fname));
            if (!fs.existsSync(filePath)) return res.status(404).send('Arquivo não encontrado no disco.');

            const lower = filePath.toLowerCase();
            const mime = lower.endsWith('.xml') ? 'application/xml; charset=utf-8'
                : (lower.endsWith('.pdf') ? 'application/pdf' : 'text/plain; charset=utf-8');
            res.setHeader('Content-Type', mime);
            res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(orig || fname)}"`);
            res.sendFile(filePath);
        } catch (err) {
            res.status(500).send('Erro ao abrir documento.');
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
            const raw = await dbGet(`SELECT danfe_filename, proposal_filename, sales_order_filename FROM checklist_test_orders WHERE id = ?`, [id]);
            if (raw) {
                [raw.danfe_filename, raw.proposal_filename, raw.sales_order_filename].filter(Boolean).forEach((fn) => {
                    const fp = path.join(DANFE_DIR, path.basename(fn));
                    if (fs.existsSync(fp)) { try { fs.unlinkSync(fp); } catch (e) {} }
                });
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
                if (!req.isChecklistSuperAdmin) {
                    return res.status(403).json({ error: 'Apenas o Administrador pode limpar todos os cards de teste.' });
                }
                const filesRows = await dbAll(`SELECT danfe_filename, proposal_filename, sales_order_filename FROM checklist_test_orders`);
                for (const r of filesRows) {
                    [r.danfe_filename, r.proposal_filename, r.sales_order_filename].filter(Boolean).forEach((fn) => {
                        const fp = path.join(DANFE_DIR, path.basename(fn));
                        if (fs.existsSync(fp)) { try { fs.unlinkSync(fp); } catch (e) {} }
                    });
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
