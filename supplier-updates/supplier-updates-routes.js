const nodemailer = require('nodemailer');
const crypto = require('crypto');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const xlsx = require('xlsx');

const HEADER_LOGO_PATH = path.join(__dirname, '..', 'media', 'tecfag_logo_white.png');
const PUBLIC_BASE_URL = process.env.BASE_URL || 'https://tecfag-mrp.onrender.com';

/**
 * Módulo de Follow-up Automático & Portal Magic Link de Fornecedores (Colunas 2 e 3)
 * - 1 E-mail Consolidado por Fornecedor (Projetos Vendidos + Estoque) em EN+ZH / EN / PT
 * - Blindagem Anti-Mistura Multi-Fornecedor em 4 Camadas (Isolamento de Sub-Ordem, Quarentena de PI-PRJ provisória,
 *   Auditoria de Conflito de Prefixo/Fabricante e Desduplicação de Invoice Compartilhada + Ocultação de Cliente Final)
 * - E-mail Oficial de Apresentação (Onboarding) controlado antes da ativação automática
 * - Portal Público 1-Clique (Magic Link sem senha, Mobile & WeChat-Friendly) que atualiza os cards automaticamente
 * - Automação semanal iniciada DESLIGADA (enabled = 0) por padrão até aprovação formal do layout
 */
module.exports = function registerSupplierUpdatesModule({ app, mrpDb, authenticateToken, uploadsDir }) {
    const EFFECTIVE_UPLOADS_DIR = uploadsDir || path.join(__dirname, '..', 'uploads');
    if (!fs.existsSync(EFFECTIVE_UPLOADS_DIR)) {
        try { fs.mkdirSync(EFFECTIVE_UPLOADS_DIR, { recursive: true }); } catch (e) {}
    }

    const MAX_PORTAL_FILE_BYTES = 8 * 1024 * 1024; // Limite seguro de 8 MB por arquivo (protege o disco persistente de 1GB do Render contra vídeos pesados)

    const portalUpload = multer({
        storage: multer.diskStorage({
            destination: (req, file, cb) => cb(null, EFFECTIVE_UPLOADS_DIR),
            filename: (req, file, cb) => {
                const safeExt = path.extname(file.originalname || '').replace(/[^a-zA-Z0-9.]/g, '').slice(0, 10);
                const base = path.basename(file.originalname || 'file', path.extname(file.originalname || ''))
                    .replace(/[^a-zA-Z0-9_-]/g, '_')
                    .slice(0, 40);
                cb(null, `sup_portal_${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${base}${safeExt}`);
            }
        }),
        limits: { fileSize: MAX_PORTAL_FILE_BYTES, files: 5 }
    });

    const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
        mrpDb.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });

    const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
        mrpDb.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });

    const dbAll = (sql, params = []) => new Promise((resolve, reject) => {
        mrpDb.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });

    const safeJson = (val, fallback) => {
        if (!val) return fallback;
        if (typeof val === 'object') return val;
        try { return JSON.parse(val); } catch (e) { return fallback; }
    };

    const escapeHtml = (str) => String(str === null || str === undefined ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const normalizeStr = (s) => String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

    /**
     * Higieniza strings de e-mail coladas de planilhas/clientes de e-mail
     * Ex: 'Tiffany"<operatorworkshop@xunzhousupply.com' -> 'operatorworkshop@xunzhousupply.com'
     * Ex: 'Ruby <hl@hualian.biz>' -> 'hl@hualian.biz'
     */
    function extractCleanEmails(raw) {
        if (!raw) return [];
        const matches = String(raw).match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
        return Array.from(new Set(matches.map(e => e.trim().toLowerCase())));
    }

    const DEFAULT_FIXED_CC = 'gilson@tecfag.com.br, projetos@grupo.tecfag.com.br';

    // Lista oficial dos 9 fornecedores validados na planilha pelo Gilson
    const VERIFIED_SPREADSHEET_SUPPLIERS = [
        {
            matchTokens: ['brother machinery', 'wenzhou brother'],
            canonicalName: 'Brother Machinery Group Co., Ltd.',
            aliases: 'WENZHOU BROTHER INTERNATIONAL TRADE CO LT | BIT | BPM',
            invoicePrefixes: ['BIT', 'BPM'],
            country: 'China',
            contact_person: 'Jacky',
            contact_email: 'pmachine@cn-brother.com',
            cc_emails: 'md@cn-brother.com',
            preferred_lang: 'EN+ZH',
            lead_time_fabrication_days: 30,
            auto_followup_enabled: 1
        },
        {
            matchTokens: ['hualian machinery'],
            canonicalName: 'Hualian Machinery Group Co., Ltd.',
            aliases: 'HUALIAN MACHINERY GROUP CO., LTD. | HL',
            invoicePrefixes: ['HL'],
            country: 'China',
            contact_person: 'Carrie / Raina / Jelena (Sales Team C)',
            contact_email: 'salesteamc@hualianmachinery.com',
            cc_emails: 'hl@hualian.biz',
            preferred_lang: 'EN+ZH',
            lead_time_fabrication_days: 35,
            auto_followup_enabled: 1
        },
        {
            matchTokens: ['shanghai royal', 'royal pharmaceutical'],
            canonicalName: 'Shanghai Royal Pharmaceutical Machinery Co., Ltd',
            aliases: 'ROYAL PHARMACEUTICAL MACHINERY LIMITED | RYPM',
            invoicePrefixes: ['RYPM'],
            country: 'China',
            contact_person: 'Diana',
            contact_email: 'dianawang@pharmacymachine.com',
            cc_emails: '',
            preferred_lang: 'EN+ZH',
            lead_time_fabrication_days: 40,
            auto_followup_enabled: 1
        },
        {
            matchTokens: ['wenzhou urban', 'urban machinery', 'urban imp'],
            canonicalName: 'Wenzhou Urban Machinery Co.,Ltd',
            aliases: 'WENZHOU URBAN IMP AND EXP CO.,LTD | UBM | U02B | U23B',
            invoicePrefixes: ['U02B', 'U23B'],
            country: 'China',
            contact_person: 'Abby',
            contact_email: 'abby@urbanpackline.com',
            cc_emails: 'daniel@urbanpackline.com',
            preferred_lang: 'EN+ZH',
            lead_time_fabrication_days: 40,
            auto_followup_enabled: 1
        },
        {
            matchTokens: ['guangdong shengwei', 'shengwei'],
            canonicalName: 'Guangdong Shengwei Machinery Technology Co., Ltd.',
            aliases: 'SHENGWEI(HONGKONG)TECHNOLOGY CO.,LIMITED | SW',
            invoicePrefixes: ['SW'],
            country: 'China',
            contact_person: 'Hellena',
            contact_email: 'sale4@stswjx.com',
            cc_emails: '',
            preferred_lang: 'EN+ZH',
            lead_time_fabrication_days: 35,
            auto_followup_enabled: 1
        },
        {
            matchTokens: ['ningbo yuyao', 'yuyao packaging'],
            canonicalName: 'Ningbo Yuyao Packaging Co., Ltd.',
            aliases: 'YUYAO PACKAGING | YY | PIYY',
            invoicePrefixes: ['YY', 'PIYY'],
            country: 'China',
            contact_person: 'Tiffany',
            contact_email: 'operatorworkshop@xunzhousupply.com',
            cc_emails: '',
            preferred_lang: 'EN+ZH',
            lead_time_fabrication_days: 40,
            auto_followup_enabled: 1
        },
        {
            matchTokens: ['ningbo july', 'julyr industrial', 'july packaging'],
            canonicalName: 'Ningbo July Packaging Co., Ltd.',
            aliases: 'JULYR INDUSTRIAL LIMITED | JULY MACHINERY | 26JL | JL',
            invoicePrefixes: ['26JL', '25JL', 'JL'],
            country: 'China',
            contact_person: 'Michael',
            contact_email: 'sales@julypack.com',
            cc_emails: '',
            preferred_lang: 'EN+ZH',
            lead_time_fabrication_days: 35,
            auto_followup_enabled: 1
        },
        {
            matchTokens: ['vgopack', 'amy machinery', 'foshan vgopack', 'liracon'],
            canonicalName: 'Foshan Vgopack Machinery Co., Ltd. (Amy Machinery)',
            aliases: 'Amy Machinery | FOSHAN VGOPACK MACHINERY CO., LTD | VGOPACK MACHINERY | Liracon/Amy | VGO',
            invoicePrefixes: ['VGO'],
            country: 'China',
            contact_person: 'Amy Liu',
            contact_email: 'amy.liu@vgopack.com',
            cc_emails: '',
            preferred_lang: 'EN+ZH',
            lead_time_fabrication_days: 40,
            auto_followup_enabled: 1
        },
        {
            matchTokens: ['zhejiang haizhou', 'haizhou packing'],
            canonicalName: 'Zhejiang Haizhou Packing Machinery Co., Ltd.',
            aliases: 'ZHEJIANG HAIZHOU PACKING MACHINERY CO.,LTD | HZGY | HZGG',
            invoicePrefixes: ['HZ'],
            country: 'China',
            contact_person: 'Amanda',
            contact_email: 'amanda@hz-pk.cn',
            cc_emails: '',
            preferred_lang: 'EN+ZH',
            lead_time_fabrication_days: 40,
            auto_followup_enabled: 1
        }
    ];

    // Mapa de SKUs -> Fabricante oficial a partir de skus.csv (para auditoria cruzada da Camada 3)
    const erpSkuManufacturerMap = {};
    function initErpSkuManufacturerMap() {
        try {
            const skusPath = path.join(__dirname, '..', 'skus.csv');
            if (!fs.existsSync(skusPath)) return;
            const wb = xlsx.readFile(skusPath);
            const sheet = wb.Sheets[wb.SheetNames[0]];
            const rows = xlsx.utils.sheet_to_json(sheet, { header: 1 });
            const hdr = rows[0] || [];
            const codeIdx = hdr.findIndex(h => /^C[óo]digo$/i.test(String(h || '').trim())) >= 0
                ? hdr.findIndex(h => /^C[óo]digo$/i.test(String(h || '').trim()))
                : 2;
            const oldCodeIdx = hdr.findIndex(h => /C[óo]d\.\s*Antigo/i.test(String(h || '').trim()));
            const supIdx = hdr.findIndex(h => /Nome Fabricante/i.test(String(h || '').trim()));
            if (supIdx < 0) return;

            for (let i = 1; i < rows.length; i++) {
                const r = rows[i];
                if (!r || !r[supIdx]) continue;
                const mfg = String(r[supIdx]).trim();
                if (!mfg) continue;
                const paCode = String(r[codeIdx] || '').trim().toUpperCase();
                if (paCode && paCode.length >= 4) erpSkuManufacturerMap[paCode] = mfg;
                if (oldCodeIdx >= 0) {
                    const oemCode = String(r[oldCodeIdx] || '').trim().toUpperCase();
                    if (oemCode && oemCode.length >= 4 && !['SUPPORT PLATFORM', 'CONVEYOR', 'HOPPER'].includes(oemCode)) {
                        if (!erpSkuManufacturerMap[oemCode]) erpSkuManufacturerMap[oemCode] = mfg;
                    }
                }
            }
        } catch (err) {
            console.warn('[SUPPLIER UPDATES] Aviso ao mapear fabricantes de skus.csv:', err.message);
        }
    }
    initErpSkuManufacturerMap();

    let isSupplierBatchRunning = false;

    function getBrazilNowParts() {
        const now = new Date();
        const fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Sao_Paulo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        });
        const parts = {};
        fmt.formatToParts(now).forEach(p => { parts[p.type] = p.value; });
        const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const dayOfWeek = weekdayMap[parts.weekday] !== undefined ? weekdayMap[parts.weekday] : now.getDay();
        const hourNum = parseInt(parts.hour, 10) % 24;
        const minNum = parseInt(parts.minute, 10) || 0;
        return {
            now,
            dayOfWeek,
            hourNum,
            minNum,
            minutesOfDay: hourNum * 60 + minNum,
            hhmm: `${String(hourNum).padStart(2, '0')}:${String(minNum).padStart(2, '0')}`,
            dateKey: `${parts.year}-${parts.month}-${parts.day}`,
            brDateFormatted: `${parts.day}/${parts.month}/${parts.year}`,
            enDateFormatted: `${parts.year}-${parts.month}-${parts.day}`
        };
    }

    function createSmtpTransporter() {
        if (!process.env.SMTP_HOST || process.env.SMTP_HOST === 'smtp.exemplo.com' || !process.env.SMTP_USER) {
            return null;
        }
        return nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT, 10) || 587,
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            },
            tls: { rejectUnauthorized: false }
        });
    }

    /**
     * Camada 4 de Blindagem: Higienização Inversa (Para o Fornecedor Externo)
     * - Remove qualquer menção ao nome comercial / razão social do cliente brasileiro da Tecfag
     * - Remove tags internas em português (ex: "[PEÇA REPOSIÇÃO SOL-PEC-...]")
     * - Mantém intactos os códigos OEM, tensões 220V/380V 60Hz e especificações de engenharia em inglês
     */
    function sanitizeSupplierFacingDescription(rawDesc, clientNamesToStrip = []) {
        if (!rawDesc) return 'Industrial Equipment / Spare Parts';
        let s = String(rawDesc);

        // Remover tags internas de solicitações de peças
        s = s.replace(/\[PE[ÇC]A[^\]]*\]/gi, '').trim();
        // Remover sufixo "Cliente: RAZAO SOCIAL..."
        s = s.replace(/[-–—•|,(]*\s*cliente\s*:\s*[^)\n]+/gi, '');

        // Remover nomes explícitos de clientes vinculados
        for (const cName of clientNamesToStrip) {
            if (!cName || cName === '-' || cName.length < 3) continue;
            const escaped = cName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            s = s.replace(new RegExp(`\\(\\s*${escaped}\\s*\\)`, 'gi'), '');
            s = s.replace(new RegExp(escaped, 'gi'), '');
        }

        // Remover razões sociais brasileiras residuais com LTDA / S.A.
        s = s.replace(/\(\s*[A-Z0-9\s.&/-]{4,}\s+(LTDA\.?|S\.?A\.?|S\/A|EIRELI|ME|EPP)\s*\)/gi, '');

        // Corrigir typo clássico de digitação em faturas ("06Hz" -> "60Hz") apenas visualmente sem perder sentido
        s = s.replace(/\b06\s*Hz\b/gi, '60Hz');

        s = s.replace(/\s{2,}/g, ' ').replace(/^[\s\-–—,:;|]+|[\s\-–—,:;|]+$/g, '').trim();
        return s || 'Industrial Packaging / Automation Equipment';
    }

    /**
     * Higieniza texto vindo do fornecedor para gerar sugestão segura em português para o comercial (Segunda-feira 07:30)
     */
    function buildClientSafeDraftFromSupplierUpdate({ progressPct, newReadyDate, blockerCode, remarks }) {
        const stageMapPt = {
            0: 'Pedido confirmado na programação fabril para início de manufatura.',
            25: 'Equipamento em etapa inicial de usinagem de componentes e preparação estrutural.',
            50: 'Equipamento em etapa intermediária de montagem mecânica industrial.',
            75: 'Montagem mecânica concluída; equipamento em fase de integração elétrica (60Hz) e testes operacionais (FAT).',
            100: 'Fabricação industrial concluída e aprovada nos testes internos; em preparação de embalagem para embarque.'
        };
        const basePt = stageMapPt[progressPct] || 'Fabricação industrial em andamento regular conforme cronograma acompanhado pela Engenharia Tecfag.';
        if (blockerCode && blockerCode !== 'NONE') {
            return `${basePt} (Atenção interna: Há ponto técnico sinalizado pela fábrica para alinhamento da Engenharia Tecfag).`;
        }
        if (newReadyDate) {
            const parts = String(newReadyDate).split('-');
            const brDt = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : newReadyDate;
            return `${basePt} Previsão atualizada de término fabril: ${brDt}.`;
        }
        return basePt;
    }

    /**
     * Verifica se um fornecedor corresponde a um nome de fabricante do ERP / Invoice
     */
    function doesSupplierMatchName(supplier, candidateName) {
        if (!supplier || !candidateName) return false;
        const candNorm = normalizeStr(candidateName);
        if (!candNorm || candNorm === 'fornecedor internacional') return false;

        const tokens = [
            supplier.name,
            ...(String(supplier.aliases || '').split(/[|,;]+/))
        ]
            .map(t => normalizeStr(t))
            .filter(t => t.length >= 2);

        return tokens.some(tok => {
            if (tok.length <= 3) {
                const words = candNorm.split(' ');
                return words.includes(tok);
            }
            return candNorm.includes(tok) || tok.includes(candNorm);
        });
    }

    /**
     * Identifica se o prefixo da Invoice pertence inequivocamente a OUTRO fornecedor conhecido
     * (Camada 3 de Blindagem Anti-Mistura)
     */
    function detectInvoicePrefixConflict(invoiceNumber, currentSupplier, allSuppliers) {
        const inv = String(invoiceNumber || '').trim().toUpperCase();
        if (!inv || /^PI-PRJ|^PO-PRJ/i.test(inv)) return null;

        const prefixRules = [
            { regex: /^(BIT|BPM)\d/i, matchToken: 'brother' },
            { regex: /^HL\d/i, matchToken: 'hualian' },
            { regex: /^U(02|23)B\d/i, matchToken: 'urban' },
            { regex: /^SW20\d/i, matchToken: 'shengwei' },
            { regex: /^RYPM\d/i, matchToken: 'royal' },
            { regex: /^(PI)?YY(LP)?20\d/i, matchToken: 'yuyao' },
            { regex: /^\d{2}JL\d/i, matchToken: 'july' },
            { regex: /^VGO20\d/i, matchToken: 'vgopack' }
        ];

        for (const rule of prefixRules) {
            if (rule.regex.test(inv)) {
                const curNorm = normalizeStr(`${currentSupplier.name} ${currentSupplier.aliases || ''}`);
                if (!curNorm.includes(rule.matchToken)) {
                    const trueOwner = allSuppliers.find(s => normalizeStr(`${s.name} ${s.aliases || ''}`).includes(rule.matchToken));
                    return trueOwner ? trueOwner.name : rule.matchToken.toUpperCase();
                }
            }
        }
        return null;
    }

    /**
     * MOTOR CENTRAL DE BLINDAGEM EM 4 CAMADAS:
     * Carrega todos os fornecedores e agrupa as ordens das Colunas 2 (EM_FABRICACAO) e 3 (PACKING_LIST_EMBARQUE),
     * separando estritamente ordens válidas das ordens em quarentena (rascunhos PI-PRJ / conflito multi-fornecedor).
     */
    async function loadSupplierFollowupWorkspace({ includeCol3 = true } = {}) {
        const [suppliers, rawOrders, rawItems, rawProjects, settings] = await Promise.all([
            dbAll('SELECT * FROM stock_suppliers ORDER BY name ASC'),
            dbAll(`SELECT * FROM stock_orders WHERE stage IN ('EM_FABRICACAO', 'PACKING_LIST_EMBARQUE') ORDER BY id DESC`),
            dbAll('SELECT * FROM stock_order_items ORDER BY id ASC'),
            dbAll('SELECT code, client, project_name, fase, setup_specs, pending_issue, pending_issue_desc, import_fabrication_end_date FROM projects'),
            getSupplierFollowupSettings()
        ]);

        // Garantir que todo fornecedor possua um portal_token único
        for (const sup of suppliers) {
            if (!sup.portal_token) {
                const newTok = crypto.randomBytes(18).toString('hex');
                sup.portal_token = newTok;
                await dbRun('UPDATE stock_suppliers SET portal_token = ? WHERE id = ?', [newTok, sup.id]).catch(() => {});
            }
        }

        const itemsByOrder = {};
        rawItems.forEach(it => {
            if (!itemsByOrder[it.order_id]) itemsByOrder[it.order_id] = [];
            itemsByOrder[it.order_id].push(it);
        });

        const projectsByCode = {};
        rawProjects.forEach(p => {
            projectsByCode[p.code] = p;
            const shortC = String(p.code || '').replace(/^PRJTEC0+/, 'PRJ');
            if (shortC) projectsByCode[shortC] = p;
        });

        // Mapear quantos fornecedores distintos existem por projeto em TODAS as ordens (para flag multi-fornecedor)
        const allProjectOrders = await dbAll('SELECT id, po_number, project_code, supplier_id, supplier_name, invoice_number, stage FROM stock_orders WHERE project_code IS NOT NULL AND TRIM(project_code) != ""');
        const ordersCountByProject = {};
        allProjectOrders.forEach(po => {
            const c = String(po.project_code).trim();
            if (!ordersCountByProject[c]) ordersCountByProject[c] = [];
            ordersCountByProject[c].push(po);
        });

        const quarantinedOrders = [];
        const validOrdersBySupplierId = {};
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        for (const ord of rawOrders) {
            if (!includeCol3 && ord.stage === 'PACKING_LIST_EMBARQUE') continue;

            const ordItems = itemsByOrder[ord.id] || [];
            const rawSuppName = String(ord.supplier_name || '').trim();
            const rawInv = String(ord.invoice_number || '').trim();

            // 0. Exclusão manual pelo comprador
            if (Number(ord.exclude_from_followup) === 1) {
                quarantinedOrders.push({
                    order_id: ord.id,
                    po_number: ord.po_number,
                    invoice_number: rawInv,
                    stage: ord.stage,
                    supplier_name: rawSuppName,
                    project_code: ord.project_code,
                    client_name: ord.client_name,
                    reason_code: 'MANUAL_EXCLUDED',
                    reason_label: 'Pausado manualmente pelo comprador para não entrar na cobrança automática.'
                });
                continue;
            }

            // CAMADA 2: Quarentena de Card Provisório / Genérico ("Fornecedor Internacional" ou "PI-PRJ..." sem fatura real)
            const isGenericSupplierText = !rawSuppName || normalizeStr(rawSuppName) === 'fornecedor internacional' || normalizeStr(rawSuppName) === 'a definir';
            const isPlaceholderInvoice = /^PI-PRJ/i.test(rawInv) || /^PO-PRJ/i.test(rawInv) || !rawInv;

            if (isGenericSupplierText || (isPlaceholderInvoice && !ord.invoice_file_path) || (isGenericSupplierText && isPlaceholderInvoice)) {
                const siblingOrders = ord.project_code ? (ordersCountByProject[ord.project_code] || []).filter(x => x.id !== ord.id) : [];
                const siblingNote = siblingOrders.length > 0
                    ? ` (Projeto Multi-Fornecedor: já possui outra ordem ${siblingOrders.map(s => `${s.po_number} [${s.invoice_number}]`).join(', ')})`
                    : '';
                quarantinedOrders.push({
                    order_id: ord.id,
                    po_number: ord.po_number,
                    invoice_number: rawInv || '-',
                    stage: ord.stage,
                    supplier_name: rawSuppName || 'Fornecedor Internacional',
                    project_code: ord.project_code,
                    client_name: ord.client_name,
                    reason_code: 'PLACEHOLDER_PROFORMA',
                    reason_label: `Bloqueado pela Blindagem Multi-Fornecedor: Invoice provisória (${rawInv || 'Sem nº'}) / Fornecedor genérico ("${rawSuppName || '-'}")${siblingNote}. Vincule a Proforma oficial do fabricante antes de cobrar.`
                });
                continue;
            }

            // Resolver o fornecedor dono desta ordem (por supplier_id válido ou match estrito de nome/alias)
            let matchedSupplier = null;
            if (ord.supplier_id) {
                matchedSupplier = suppliers.find(s => Number(s.id) === Number(ord.supplier_id)) || null;
            }
            if (!matchedSupplier && rawSuppName) {
                matchedSupplier = suppliers.find(s => doesSupplierMatchName(s, rawSuppName)) || null;
            }

            if (!matchedSupplier) {
                quarantinedOrders.push({
                    order_id: ord.id,
                    po_number: ord.po_number,
                    invoice_number: rawInv,
                    stage: ord.stage,
                    supplier_name: rawSuppName,
                    project_code: ord.project_code,
                    client_name: ord.client_name,
                    reason_code: 'UNREGISTERED_SUPPLIER',
                    reason_label: `Fornecedor "${rawSuppName}" ainda não está vinculado no cadastro oficial de Fornecedores.`
                });
                continue;
            }

            // CAMADA 3A: Verificar se o prefixo da Invoice conflita com outro fornecedor (Ex: Invoice U02B da Urban amarrada por engano no ID da Brother)
            const prefixConflictOwner = detectInvoicePrefixConflict(rawInv, matchedSupplier, suppliers);
            if (prefixConflictOwner) {
                quarantinedOrders.push({
                    order_id: ord.id,
                    po_number: ord.po_number,
                    invoice_number: rawInv,
                    stage: ord.stage,
                    supplier_name: matchedSupplier.name,
                    project_code: ord.project_code,
                    client_name: ord.client_name,
                    reason_code: 'INVOICE_SUPPLIER_CONFLICT',
                    reason_label: `Conflito de Fabricante bloqueado: A Invoice "${rawInv}" possui assinatura/prefixo de "${prefixConflictOwner}", mas o card estava vinculado a "${matchedSupplier.name}".`
                });
                continue;
            }

            // CAMADA 1 & 3B: Isolar estritamente os itens desta sub-ordem (stock_order_items) — NUNCA usar projects.sku geral!
            const distinctPrjCodes = new Set();
            const clientNamesToStrip = [];
            if (ord.project_code) distinctPrjCodes.add(String(ord.project_code).trim());
            if (ord.client_name) clientNamesToStrip.push(String(ord.client_name).trim());

            ordItems.forEach(it => {
                if (it.project_code) distinctPrjCodes.add(String(it.project_code).trim());
                if (it.client_name) clientNamesToStrip.push(String(it.client_name).trim());
            });

            const linkedProjects = Array.from(distinctPrjCodes)
                .map(c => projectsByCode[c])
                .filter(Boolean);
            linkedProjects.forEach(lp => {
                if (lp.client) clientNamesToStrip.push(String(lp.client).trim());
            });

            // Coletar tensão elétrica configurada na Ficha de Setup dos projetos vinculados (se houver)
            const voltageSpecs = Array.from(new Set(
                linkedProjects
                    .map(lp => {
                        const sp = safeJson(lp.setup_specs, {});
                        return sp && sp.tensao_eletrica ? String(sp.tensao_eletrica).trim() : '';
                    })
                    .filter(Boolean)
            ));

            const cleanItems = [];
            const itemConflicts = [];

            for (const it of ordItems) {
                const rawItemSku = String(it.sku || '').trim();
                const upperSku = rawItemSku.toUpperCase();
                if (upperSku === 'NULL' && /express cost|freight/i.test(String(it.description || ''))) {
                    continue; // Não cobrar status de fabricação sobre linha contábil de frete expresso
                }

                // Se a ordem NÃO tem PDF de invoice oficial anexado e o SKU no ERP pertence exclusivamente a outro fabricante, bloquear item
                if (!ord.invoice_file_path && upperSku && erpSkuManufacturerMap[upperSku]) {
                    const erpMfg = erpSkuManufacturerMap[upperSku];
                    if (!doesSupplierMatchName(matchedSupplier, erpMfg)) {
                        itemConflicts.push(`${rawItemSku} (Fabricante ERP: ${erpMfg})`);
                        continue;
                    }
                }

                const cleanDesc = sanitizeSupplierFacingDescription(it.description || rawItemSku, clientNamesToStrip);
                const displayModel = (rawItemSku && upperSku !== 'NULL' && !/^PA[A-Z]{2,6}\d{3,6}$/i.test(rawItemSku))
                    ? rawItemSku
                    : '';

                cleanItems.push({
                    id: it.id,
                    model: displayModel,
                    tecfag_sku: /^PA[A-Z]{2,6}\d{3,6}$/i.test(rawItemSku) ? upperSku : (it.tecfag_sku || ''),
                    qty: Number(it.qty_ordered) || 1,
                    description: cleanDesc,
                    project_ref: it.project_code ? String(it.project_code).replace(/^PRJTEC0+/, 'PRJ-') : null
                });
            }

            if (cleanItems.length === 0 && itemConflicts.length > 0) {
                quarantinedOrders.push({
                    order_id: ord.id,
                    po_number: ord.po_number,
                    invoice_number: rawInv,
                    stage: ord.stage,
                    supplier_name: matchedSupplier.name,
                    project_code: ord.project_code,
                    client_name: ord.client_name,
                    reason_code: 'SKU_MANUFACTURER_CONFLICT',
                    reason_label: `Itens bloqueados por pertencerem a outro fabricante no ERP: ${itemConflicts.join(', ')}`
                });
                continue;
            }

            // Calcular idade na etapa e prazo alvo (Régua Dinâmica: Kickoff vs Rotina vs Reta Final FAT <= 10d)
            const leadFabDays = parseInt(matchedSupplier.lead_time_fabrication_days, 10) || 40;
            const parseDate = (dStr) => {
                if (!dStr) return null;
                const clean = String(dStr).split('T')[0];
                const dt = new Date(`${clean}T12:00:00`);
                return isNaN(dt.getTime()) ? null : dt;
            };

            const startDt = parseDate(ord.fabrication_start_date) || parseDate(ord.stage_entry_date) || parseDate(ord.invoice_date) || parseDate(ord.created_at) || today;
            const explicitEndDt = parseDate(ord.fabrication_end_date);
            const targetEndDt = explicitEndDt || new Date(startDt.getTime() + leadFabDays * 24 * 60 * 60 * 1000);
            const daysInStage = Math.max(0, Math.round((today - startDt) / (1000 * 60 * 60 * 24)));
            const daysRemaining = Math.round((targetEndDt - today) / (1000 * 60 * 60 * 24));

            let cadencePhase = 'MID_PROGRESS'; // Rotina semanal padrão
            if (ord.stage === 'PACKING_LIST_EMBARQUE') {
                cadencePhase = 'PRE_SHIPMENT_DOCS';
            } else if (daysRemaining <= 10) {
                cadencePhase = 'FINAL_FAT_10D';
            } else if (daysInStage <= 7 && !ord.last_supplier_update_at) {
                cadencePhase = 'KICKOFF_CONFIRM';
            }

            if (!validOrdersBySupplierId[matchedSupplier.id]) {
                validOrdersBySupplierId[matchedSupplier.id] = [];
            }

            validOrdersBySupplierId[matchedSupplier.id].push({
                order_id: ord.id,
                po_number: ord.po_number,
                invoice_number: rawInv,
                invoice_date: ord.invoice_date,
                stage: ord.stage,
                is_project: distinctPrjCodes.size > 0,
                project_codes: Array.from(distinctPrjCodes),
                project_short_refs: Array.from(distinctPrjCodes).map(c => c.replace(/^PRJTEC0+/, 'PRJ-')),
                voltage_specs: voltageSpecs,
                fabrication_start_date: ord.fabrication_start_date,
                fabrication_end_date: ord.fabrication_end_date || targetEndDt.toISOString().split('T')[0],
                has_explicit_end_date: !!explicitEndDt,
                etd_date: ord.etd_date,
                packing_list_attached: !!ord.packing_list_file_path,
                days_in_stage: daysInStage,
                days_remaining: daysRemaining,
                cadence_phase: cadencePhase,
                progress_pct: Number(ord.supplier_progress_pct) || 0,
                blocker_code: ord.supplier_blocker_code || 'NONE',
                blocker_note: ord.supplier_blocker_note || '',
                last_supplier_update_at: ord.last_supplier_update_at || null,
                items: cleanItems
            });
        }

        // CAMADA 4B: Desduplicar Invoices Compartilhadas dentro do mesmo fornecedor (ex: BIT26-1014W em PO-PRJ052 e PO-PRJ056)
        const supplierBundles = suppliers.map(sup => {
            const rawList = validOrdersBySupplierId[sup.id] || [];
            const groupedMap = new Map();

            rawList.forEach(entry => {
                const invKey = entry.invoice_number ? `${entry.stage}::${entry.invoice_number.toUpperCase()}` : `ORD::${entry.order_id}`;
                if (!groupedMap.has(invKey)) {
                    groupedMap.set(invKey, {
                        ...entry,
                        order_ids: [entry.order_id],
                        po_numbers: [entry.po_number]
                    });
                } else {
                    const existing = groupedMap.get(invKey);
                    if (!existing.order_ids.includes(entry.order_id)) existing.order_ids.push(entry.order_id);
                    if (!existing.po_numbers.includes(entry.po_number)) existing.po_numbers.push(entry.po_number);
                    entry.project_codes.forEach(pc => {
                        if (!existing.project_codes.includes(pc)) existing.project_codes.push(pc);
                    });
                    entry.project_short_refs.forEach(pr => {
                        if (!existing.project_short_refs.includes(pr)) existing.project_short_refs.push(pr);
                    });
                    entry.voltage_specs.forEach(vs => {
                        if (!existing.voltage_specs.includes(vs)) existing.voltage_specs.push(vs);
                    });
                    existing.is_project = existing.is_project || entry.is_project;
                }
            });

            const consolidatedOrders = Array.from(groupedMap.values());
            const col2Orders = consolidatedOrders.filter(o => o.stage === 'EM_FABRICACAO');
            const col3Orders = consolidatedOrders.filter(o => o.stage === 'PACKING_LIST_EMBARQUE');

            const toEmails = extractCleanEmails(sup.contact_email);
            const ccEmails = extractCleanEmails(sup.cc_emails);

            // Verificar silêncio > 48h após último envio
            let silenceHours = null;
            let needsWechatPing = false;
            if (sup.last_followup_sent_at && consolidatedOrders.length > 0) {
                const sentTs = new Date(sup.last_followup_sent_at).getTime();
                const respTs = sup.last_portal_response_at ? new Date(sup.last_portal_response_at).getTime() : 0;
                if (sentTs > respTs) {
                    silenceHours = Math.round((Date.now() - sentTs) / (1000 * 60 * 60));
                    if (silenceHours >= 48) needsWechatPing = true;
                }
            }

            return {
                supplier: {
                    ...sup,
                    clean_to_emails: toEmails,
                    clean_cc_emails: ccEmails,
                    portal_url: `${PUBLIC_BASE_URL}/supplier-portal/${sup.portal_token}`
                },
                orders: consolidatedOrders,
                col2Count: col2Orders.length,
                col3Count: col3Orders.length,
                totalActiveCount: consolidatedOrders.length,
                hasValidEmail: toEmails.length > 0,
                isEligibleForWeekly: Number(sup.auto_followup_enabled) === 1 && toEmails.length > 0 && consolidatedOrders.length > 0,
                silenceHours,
                needsWechatPing
            };
        });

        return {
            settings,
            suppliers: supplierBundles,
            quarantinedOrders
        };
    }

    async function getSupplierFollowupSettings() {
        let row = await dbGet('SELECT * FROM supplier_followup_settings WHERE id = 1');
        if (!row) {
            await dbRun(`
                INSERT OR IGNORE INTO supplier_followup_settings
                (id, enabled, day_of_week, send_time, fixed_cc_emails, include_col3_docs, require_onboarding_first)
                VALUES (1, 0, 3, '20:00', ?, 1, 1)
            `, [DEFAULT_FIXED_CC]);
            row = await dbGet('SELECT * FROM supplier_followup_settings WHERE id = 1');
        }
        return row;
    }

    /**
     * Bloco HTML de Assinatura Executiva Oficial (Gilson Donato & Fernando)
     */
    function buildOfficialSignatureFooterHtml(isPt = false) {
        return `
            <div style="margin-top: 22px; padding-top: 16px; border-top: 1px solid #e2e8f0; font-size: 12.5px; color: #334155; line-height: 1.55;">
                <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse;">
                    <tr>
                        <td width="50%" valign="top" style="padding-right: 12px;">
                            <strong style="color: #b91c1c; font-size: 13px;">GILSON DONATO</strong><br>
                            <span style="font-weight: 700; color: #0f172a;">CEO • Grupo Tecfag</span><br>
                            ✉️ <a href="mailto:gilson@tecfag.com.br" style="color: #0284c7; text-decoration: none;">gilson@tecfag.com.br</a><br>
                            💬 WeChat ID: <strong>gilsondonato</strong>
                        </td>
                        <td width="50%" valign="top" style="padding-left: 12px; border-left: 1px dashed #cbd5e1;">
                            <strong style="color: #b91c1c; font-size: 13px;">FERNANDO</strong><br>
                            <span style="font-weight: 700; color: #0f172a;">${isPt ? 'Engenharia &amp; Projetos' : 'Engineering &amp; Projects Dept.'}</span><br>
                            ✉️ <a href="mailto:projetos@grupo.tecfag.com.br" style="color: #0284c7; text-decoration: none;">projetos@grupo.tecfag.com.br</a><br>
                            💬 WeChat ID: <strong>wxid_lahb69yx86hv22</strong>
                        </td>
                    </tr>
                </table>
            </div>
        `;
    }

    /**
     * LAYOUT 1: E-MAIL OFICIAL DE APRESENTAÇÃO DO NOVO PORTAL DE FORNECEDORES (ONBOARDING)
     */
    function buildSupplierOnboardingEmailPayload(bundle, settings, { testRecipientEmail = null, forBrowserPreview = false } = {}) {
        const sup = bundle.supplier;
        const lang = String(sup.preferred_lang || 'EN+ZH').toUpperCase();
        const isPt = lang === 'PT';
        const showZh = lang === 'EN+ZH';
        const hasHeaderLogo = fs.existsSync(HEADER_LOGO_PATH);
        const logoSrc = forBrowserPreview ? '/media/tecfag_logo_white.png' : 'cid:tecfag_header_logo';
        const headerLogoHtml = hasHeaderLogo
            ? `<div style="margin-bottom: 12px;"><img src="${logoSrc}" alt="Grupo Tecfag" width="142" height="34" style="width: 142px; height: 34px; display: block; border: 0;" /></div>`
            : '';

        const contactGreeting = sup.contact_person && !/sales dept/i.test(sup.contact_person)
            ? sup.contact_person
            : sup.name;

        const portalLink = testRecipientEmail ? `${sup.portal_url}?preview=1` : sup.portal_url;

        const baseSubject = isPt
            ? `🤝 Importante & Simples: Como vamos acompanhar nossos pedidos em fabricação — Grupo Tecfag`
            : `🤝 Simple & Important: How Tecfag Will Follow Up on Orders in Production (${sup.name})`;
        const subject = testRecipientEmail ? `🧪 [TESTE - E-MAIL EXPLICATIVO SIMPLES] ${baseSubject}` : baseSubject;

        const MANDATORY_INTERNAL_CC = ['gilson@tecfag.com.br', 'projetos@grupo.tecfag.com.br'];
        const fixedCc = Array.from(new Set([
            ...MANDATORY_INTERNAL_CC,
            ...extractCleanEmails((settings && settings.fixed_cc_emails) || DEFAULT_FIXED_CC)
        ]));
        const realToList = [...sup.clean_to_emails];
        const realCcList = Array.from(new Set([...sup.clean_cc_emails, ...fixedCc].filter(e => !realToList.includes(e))));

        const testBannerHtml = testRecipientEmail
            ? `<div style="background-color: #eff6ff; border: 1px dashed #3b82f6; border-left: 4px solid #1d4ed8; color: #1e3a8a; padding: 12px 14px; border-radius: 6px; font-size: 12px; margin-bottom: 18px; line-height: 1.5;">
                <strong>🧪 MODO DE APROVAÇÃO DE LAYOUT (Este aviso NÃO aparece para o fornecedor):</strong><br>
                Disparado exclusivamente para <code>${escapeHtml(testRecipientEmail)}</code>.<br>
                Quando você aprovar e disparar para <strong>${escapeHtml(sup.name)}</strong>, os destinatários reais serão:<br>
                • <strong>To (Para):</strong> <code>${escapeHtml(realToList.join(', ') || '(Sem e-mail)')}</code><br>
                • <strong>CC (Cópia):</strong> <code>${escapeHtml(realCcList.join(', ') || '-')}</code>
            </div>`
            : '';

        const bodyContentHtml = isPt ? `
            <p style="font-size: 14.5px; color: #0f172a; margin: 0 0 12px 0;">Olá <strong>${escapeHtml(contactGreeting)}</strong>, tudo bem?</p>
            <p style="font-size: 13.5px; color: #334155; line-height: 1.65; margin: 0 0 16px 0;">
                Escrevemos esta mensagem rápida para explicar, de forma bem simples, <strong>como vamos acompanhar o andamento dos nossos pedidos em fabricação daqui para frente</strong> — e <strong>por que estamos fazendo desta forma</strong>.
            </p>

            <div style="background-color: #fffbeb; border: 1px solid #fde68a; border-left: 4px solid #f59e0b; border-radius: 6px; padding: 14px 16px; margin: 16px 0;">
                <div style="font-size: 13px; font-weight: 800; color: #92400e; margin-bottom: 6px;">💡 1. Por que estamos fazendo desta forma?</div>
                <div style="font-size: 13px; color: #334155; line-height: 1.6;">
                    Aqui no Brasil, nossos clientes perguntam toda semana para nossa equipe como está a fabricação das máquinas deles, pois precisam preparar o piso de fábrica, a rede elétrica e a programação de produção.<br>
                    Trocar vários e-mails ou mensagens soltas toma muito tempo da sua equipe e da nossa, e às vezes algum detalhe importante (como tensão 60Hz, amostras ou data de prontidão) acaba atrasando.<br>
                    Com uma atualização rápida por semana, <strong>economizamos o seu tempo, resolvemos dúvidas técnicas na hora e deixamos nossos clientes seguros — o que nos ajuda a vender e comprar cada vez mais máquinas com vocês!</strong>
                </div>
            </div>

            <div style="background-color: #f8fafc; border: 1px solid #cbd5e1; border-left: 4px solid #0284c7; border-radius: 6px; padding: 14px 16px; margin: 16px 0;">
                <div style="font-size: 13px; font-weight: 800; color: #0369a1; margin-bottom: 8px;">⚙️ 2. Como vai funcionar? (Muito simples — leva 30 segundos):</div>
                <div style="font-size: 13px; color: #1e293b; line-height: 1.65;">
                    <strong>Passo 1 — Apenas 1 e-mail por semana:</strong> Somente quando houver pedidos seus ativos conosco (em <em>Fabricação</em> ou aguardando <em>Packing List</em>), você receberá 1 único e-mail semanal resumindo esses pedidos.<br><br>
                    <strong>Passo 2 — Clique em 1 botão (sem login e sem senha):</strong> Você não precisa escrever um e-mail longo de resposta. Basta clicar no botão verde dentro do e-mail (abre direto no computador ou celular).<br><br>
                    <strong>Passo 3 — Confirme 3 itens rápidos:</strong><br>
                    • Em que etapa está a produção (<code>25%</code>, <code>50%</code>, <code>75%</code> ou <code>100% Pronta</code>) e a <strong>Data Prevista de Término</strong>;<br>
                    • <strong>Se está faltando algo da Tecfag</strong> (amostras, confirmação de tensão 60Hz, desenho ou comprovante) — ao marcar, nossa Engenharia recebe um alerta imediato para resolver rápido para você;<br>
                    • <em>(Opcional)</em> Quando a máquina estiver em teste ou pronta, você pode anexar fotos, vídeo do teste ou o Packing List ali mesmo.
                </div>
            </div>

            <p style="font-size: 12.5px; color: #475569; line-height: 1.55; margin: 14px 0 0 0;">
                <em>Observação: Hoje você ainda não precisa preencher nenhum relatório — este e-mail é apenas para apresentar a novidade para que sua equipe reconheça nosso resumo semanal. Se quiser conhecer sua página exclusiva agora, basta clicar abaixo:</em>
            </p>
        ` : `
            <p style="font-size: 14.5px; color: #0f172a; margin: 0 0 10px 0;">
                Dear <strong>${escapeHtml(contactGreeting)}</strong>,
            </p>
            <p style="font-size: 13.5px; color: #334155; line-height: 1.65; margin: 0 0 10px 0;">
                We hope everything is going great with you and the team at <strong>${escapeHtml(sup.name)}</strong>!<br>
                We are sending this short message to explain in a very simple way <strong>how we will follow up on our orders in production from now on</strong> — and <strong>why we are doing this</strong>.
            </p>
            ${showZh ? `
            <p style="font-size: 12.5px; color: #475569; line-height: 1.65; margin: 0 0 16px 0;">
                您好！希望您与贵司团队一切顺遂。我们发这封简短的邮件，是为了用最简单的方式向您说明：<strong>今后我们将如何跟进在产订单的进度</strong>，以及<strong>我们为什么要采用这种方式</strong>。
            </p>` : ''}

            <!-- BLOCK 1: WHY WE ARE DOING THIS -->
            <div style="background-color: #fffbeb; border: 1px solid #fde68a; border-left: 4px solid #f59e0b; border-radius: 6px; padding: 15px 16px; margin: 16px 0;">
                <div style="font-size: 13px; font-weight: 800; color: #92400e; margin-bottom: 8px;">
                    💡 1. Why Are We Doing This? ${showZh ? '/ 为什么要采用这种方式？' : ''}
                </div>
                <div style="font-size: 13px; color: #1e293b; line-height: 1.6;">
                    Here in Brazil, our customers ask our sales and engineering teams every week about the status of their machines, because they need to prepare their factory floor, electrical installation, and production schedule.<br><br>
                    Exchanging many separate emails or messages takes too much time for your team and ours — and sometimes important details (like <strong>60Hz voltage, test samples, or ready dates</strong>) get delayed.<br><br>
                    With one simple weekly check-in, <strong>we save your team's time, solve technical questions much faster, and keep our Brazilian customers confident — helping us grow our orders together!</strong>
                    ${showZh ? `
                    <div style="margin-top: 10px; padding-top: 8px; border-top: 1px dashed #fcd34d; font-size: 12.5px; color: #78350f; line-height: 1.65;">
                        在巴西，我们的客户每周都会询问机器的生产进度，以便提前准备厂房、电力安装和生产计划。以往通过多封零散邮件沟通非常耗费双方时间，有时还会延误关键细节（如 <strong>60Hz 电压确认、测试样品或交期更新</strong>）。<br>
                        通过每周一次的简单确认，<strong>既能节省贵司宝贵时间、更快解决技术问题，也能让巴西客户更加放心，从而帮助我们共同赢得更多订单！</strong>
                    </div>` : ''}
                </div>
            </div>

            <!-- BLOCK 2: HOW IT WILL WORK -->
            <div style="background-color: #f8fafc; border: 1px solid #cbd5e1; border-left: 4px solid #0284c7; border-radius: 6px; padding: 15px 16px; margin: 16px 0;">
                <div style="font-size: 13px; font-weight: 800; color: #0369a1; margin-bottom: 10px;">
                    ⚙️ 2. How Will It Work? (Very Simple — Takes Only 30 Seconds) ${showZh ? '/ 具体如何操作？（非常简单，仅需30秒）' : ''}
                </div>
                <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 13px; color: #1e293b; line-height: 1.55;">
                    <tr>
                        <td valign="top" style="padding: 4px 8px 10px 0; width: 62px; font-weight: 800; color: #0284c7;">Step 1:</td>
                        <td style="padding: 4px 0 10px 0;">
                            <strong>Only 1 Email Per Week:</strong> Every Thursday morning (China time) — <em>only when you have active orders with us in Manufacturing or Waiting for Packing List</em> — you will receive <strong>one single summary email</strong> listing those invoices.
                            ${showZh ? '<br><span style="color: #64748b; font-size: 12px;">第一步（每周仅一封邮件）：仅当贵司有我方“生产中”或“待提供装箱单”的订单时，每周四上午（中国时间）会收到一封订单汇总邮件。</span>' : ''}
                        </td>
                    </tr>
                    <tr>
                        <td valign="top" style="padding: 4px 8px 10px 0; font-weight: 800; color: #0284c7;">Step 2:</td>
                        <td style="padding: 4px 0 10px 0;">
                            <strong>Click 1 Button (No Account, No Password):</strong> You don't need to type a long email reply. Just click the green button inside the email — it opens directly on your PC, phone, or WeChat.
                            ${showZh ? '<br><span style="color: #64748b; font-size: 12px;">第二步（一键打开，无需密码）：无需编写长篇回复邮件，只需点击邮件中的绿色按钮（电脑、手机或微信均可直接打开，无需注册或密码）。</span>' : ''}
                        </td>
                    </tr>
                    <tr>
                        <td valign="top" style="padding: 4px 8px 0 0; font-weight: 800; color: #0284c7;">Step 3:</td>
                        <td style="padding: 4px 0 0 0;">
                            <strong>Confirm 3 Quick Things:</strong><br>
                            • Select current progress (<code>25%</code>, <code>50%</code>, <code>75%</code>, or <code>100% Ready</code>) and confirm the <strong>Estimated Cargo Ready Date</strong>;<br>
                            • Tell us <strong>if anything is missing from Tecfag</strong> (samples, 60Hz voltage confirmation, drawing approval, or deposit slip) — our Engineering team gets an instant alert to help you fast!<br>
                            • <em>(Optional)</em> Upload machine photos, a short <strong>FAT test video</strong>, or the <strong>Packing List</strong> when ready.
                            ${showZh ? '<br><span style="color: #64748b; font-size: 12px;">第三步（30秒勾选三项）：① 选择生产进度（25%~100%）并确认预计完工日期；② 勾选是否缺少我方资料（如样品、60Hz电压确认、图纸确认或水单，勾选后我方工程部将立即收到提醒并跟进）；③（选填）试机或完工时可直接上传照片、试机视频（FAT）或装箱单。</span>' : ''}
                        </td>
                    </tr>
                </table>
            </div>

            <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 11px 14px; font-size: 12.5px; color: #166534; margin: 16px 0; line-height: 1.55;">
                ✅ <strong>Good to know / 温馨提示:</strong> You do not need to send a full report today — this email is just to introduce this simple process to your team so you recognize our official emails from <code>${escapeHtml(process.env.SMTP_USER || 'mrp@tecfag.com.br')}</code>.<br>
                ${showZh ? '<span style="font-size: 12px; color: #15803d;">今天您无需填写报告——本邮件仅用于提前向贵司团队介绍这一简单的新流程，方便您识别来自我方官方邮箱的每周提醒。</span>' : ''}
            </div>
        `;

        const ctaButtonHtml = `
            <div style="text-align: center; margin: 22px 0 18px 0;">
                <a href="${escapeHtml(portalLink)}" target="_blank" style="display: inline-block; background-color: #0284c7; background: linear-gradient(135deg, #0284c7 0%, #0369a1 100%); color: #ffffff; text-decoration: none; font-weight: 800; font-size: 14px; padding: 13px 26px; border-radius: 8px; box-shadow: 0 4px 10px rgba(2, 132, 199, 0.25);">
                    ${isPt ? '🔗 Visualizar Seu Portal Exclusivo Tecfag' : `🔗 View Your Dedicated Tecfag Portal ${showZh ? '/ 查看贵司专属订单通道' : ''}`}
                </a>
                <div style="font-size: 11.5px; color: #64748b; margin-top: 8px;">
                    ${isPt ? 'Atualmente você possui' : 'You currently have'} <strong>${bundle.totalActiveCount}</strong> ${isPt ? 'ordem(ns) ativa(s) em produção/pré-embarque neste link.' : 'active order(s) in manufacturing / pre-shipment on your portal.'}
                </div>
            </div>
        `;

        const html = `
            <div style="font-family: 'Segoe UI', Arial, Helvetica, sans-serif; background-color: #f1f5f9; padding: 24px 12px; color: #1e293b;">
                <div style="max-width: 680px; margin: 0 auto; background-color: #ffffff; border-radius: 10px; border: 1px solid #cbd5e1; overflow: hidden; box-shadow: 0 4px 14px rgba(15, 23, 42, 0.07);">
                    <div style="background-color: #0f172a; background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%); padding: 20px 24px; color: #ffffff; border-bottom: 4px solid #dc2626;">
                        <table width="100%" cellpadding="0" cellspacing="0">
                            <tr>
                                <td valign="top">
                                    ${headerLogoHtml}
                                    <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #fca5a5; font-weight: 800;">
                                        ${isPt ? 'COMUNICADO OFICIAL DE SUPPLY CHAIN' : 'OFFICIAL SUPPLY CHAIN &amp; ENGINEERING NOTICE'}
                                    </div>
                                    <div style="font-size: 19px; font-weight: 800; margin-top: 4px; color: #ffffff;">
                                        ${escapeHtml(sup.name)}
                                    </div>
                                </td>
                                <td align="right" valign="top">
                                    <span style="display: inline-block; background-color: #dc2626; color: #ffffff; font-size: 11px; font-weight: 800; padding: 5px 10px; border-radius: 6px;">
                                        PARTNER PORTAL
                                    </span>
                                </td>
                            </tr>
                        </table>
                    </div>
                    <div style="padding: 24px;">
                        ${testBannerHtml}
                        ${bodyContentHtml}
                        ${ctaButtonHtml}
                        ${buildOfficialSignatureFooterHtml(isPt)}
                    </div>
                    <div style="background-color: #f8fafc; padding: 12px 24px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #64748b; text-align: center;">
                        <strong>Grupo Tecfag • Industrial Machinery &amp; Automation</strong> • Bauru / São Paulo, Brazil • www.tecfag.com.br
                    </div>
                </div>
            </div>
        `;

        const toList = testRecipientEmail ? [testRecipientEmail.trim().toLowerCase()] : realToList;
        const ccList = testRecipientEmail ? [] : realCcList;

        return {
            subject,
            html,
            toList,
            ccList,
            toStr: toList.join(', '),
            ccStr: ccList.join(', '),
            realToStr: realToList.join(', '),
            realCcStr: realCcList.join(', ')
        };
    }

    /**
     * LAYOUT 2: E-MAIL SEMANAL CONSOLIDADO DE COBRANÇA DE STATUS (COLUNAS 2 E 3 + MAGIC LINK)
     */
    function buildSupplierWeeklyFollowupEmailPayload(bundle, settings, { testRecipientEmail = null, forBrowserPreview = false } = {}) {
        const brNow = getBrazilNowParts();
        const sup = bundle.supplier;
        const lang = String(sup.preferred_lang || 'EN+ZH').toUpperCase();
        const isPt = lang === 'PT';
        const showZh = lang === 'EN+ZH';
        const hasHeaderLogo = fs.existsSync(HEADER_LOGO_PATH);
        const logoSrc = forBrowserPreview ? '/media/tecfag_logo_white.png' : 'cid:tecfag_header_logo';
        const headerLogoHtml = hasHeaderLogo
            ? `<div style="margin-bottom: 12px;"><img src="${logoSrc}" alt="Grupo Tecfag" width="142" height="34" style="width: 142px; height: 34px; display: block; border: 0;" /></div>`
            : '';

        const contactGreeting = sup.contact_person && !/sales dept/i.test(sup.contact_person)
            ? sup.contact_person
            : sup.name;

        const portalLink = testRecipientEmail ? `${sup.portal_url}?preview=1` : sup.portal_url;
        const col2Orders = bundle.orders.filter(o => o.stage === 'EM_FABRICACAO');
        const col3Orders = bundle.orders.filter(o => o.stage === 'PACKING_LIST_EMBARQUE');

        const baseSubject = isPt
            ? `🏭 Atualização Semanal de Produção (${bundle.totalActiveCount} pedido(s)) — ${sup.name} | Grupo Tecfag`
            : `🏭 Weekly Production Status Request (${bundle.totalActiveCount} Active Order${bundle.totalActiveCount === 1 ? '' : 's'}) — ${sup.name} | Tecfag Brazil`;
        const subject = testRecipientEmail ? `🧪 [TESTE DE LAYOUT - COBRANÇA SEMANAL] ${baseSubject}` : baseSubject;

        const MANDATORY_INTERNAL_CC = ['gilson@tecfag.com.br', 'projetos@grupo.tecfag.com.br'];
        const fixedCc = Array.from(new Set([
            ...MANDATORY_INTERNAL_CC,
            ...extractCleanEmails((settings && settings.fixed_cc_emails) || DEFAULT_FIXED_CC)
        ]));
        const realToList = [...sup.clean_to_emails];
        const realCcList = Array.from(new Set([...sup.clean_cc_emails, ...fixedCc].filter(e => !realToList.includes(e))));

        const testBannerHtml = testRecipientEmail
            ? `<div style="background-color: #eff6ff; border: 1px dashed #3b82f6; border-left: 4px solid #1d4ed8; color: #1e3a8a; padding: 12px 14px; border-radius: 6px; font-size: 12px; margin-bottom: 18px; line-height: 1.5;">
                <strong>🧪 MODO DE APROVAÇÃO DE LAYOUT (Este aviso NÃO aparece para o fornecedor):</strong><br>
                Enviado exclusivamente para <code>${escapeHtml(testRecipientEmail)}</code> usando os pedidos reais filtrados pela <strong>Blindagem Anti-Mistura Multi-Fornecedor</strong>.<br>
                • <strong>Destinatário real (To):</strong> <code>${escapeHtml(realToList.join(', ') || '(Sem e-mail)')}</code><br>
                • <strong>Cópia real (CC):</strong> <code>${escapeHtml(realCcList.join(', ') || '-')}</code><br>
                • <em>Dica: Você pode clicar no botão de atualização abaixo com tranquilidade — no link deste teste ativamos o modo de demonstração segura (<code>?preview=1</code>).</em>
            </div>`
            : '';

        const renderCadenceBadge = (ord) => {
            if (ord.cadence_phase === 'FINAL_FAT_10D') {
                return `<span style="display: inline-block; background-color: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; padding: 2px 7px; border-radius: 4px; font-size: 10.5px; font-weight: 800;">
                    🚨 ${isPt ? 'RETA FINAL: Enviar Vídeo FAT & Plaqueta 60Hz' : `FINAL STAGE: FAT Video &amp; Packing Info Needed ${showZh ? '/ 临近交期：请提供试机视频' : ''}`}
                </span>`;
            }
            if (ord.cadence_phase === 'KICKOFF_CONFIRM') {
                return `<span style="display: inline-block; background-color: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; padding: 2px 7px; border-radius: 4px; font-size: 10.5px; font-weight: 800;">
                    🆕 ${isPt ? 'Confirmar Início & Especificação 60Hz' : `Confirm Production Start &amp; 60Hz Spec ${showZh ? '/ 请确认排产及60Hz电压' : ''}`}
                </span>`;
            }
            return `<span style="display: inline-block; background-color: #fffbeb; color: #b45309; border: 1px solid #fde68a; padding: 2px 7px; border-radius: 4px; font-size: 10.5px; font-weight: 700;">
                ⚙️ ${isPt ? 'Confirmar % Avanço & Data Prontidão' : `Weekly Progress &amp; Ready Date Check ${showZh ? '/ 常规生产进度确认' : ''}`}
            </span>`;
        };

        const renderOrderItemsCompact = (ord) => {
            if (!ord.items || ord.items.length === 0) {
                return `<div style="font-size: 12px; color: #475569;">As per Proforma Invoice <strong>${escapeHtml(ord.invoice_number)}</strong></div>`;
            }
            const maxShow = 6;
            const shown = ord.items.slice(0, maxShow).map(it => {
                const modelPrefix = it.model ? `<strong style="color: #0f172a;">${escapeHtml(it.model)}</strong> — ` : '';
                const shortDesc = it.description.length > 115 ? it.description.slice(0, 112) + '...' : it.description;
                return `<div style="margin-bottom: 3px; font-size: 12px; color: #334155; line-height: 1.4;">• <strong>${it.qty}x</strong> ${modelPrefix}${escapeHtml(shortDesc)}</div>`;
            }).join('');
            const moreCount = ord.items.length - maxShow;
            const moreHtml = moreCount > 0
                ? `<div style="font-size: 11.5px; color: #0284c7; font-weight: 700; margin-top: 2px;">+ ${moreCount} additional item(s) listed on your portal (${ord.items.reduce((s, x) => s + x.qty, 0)} total units)</div>`
                : '';
            return shown + moreHtml;
        };

        // Tabela Seção 1: Coluna 2 (EM FABRICAÇÃO)
        let col2SectionHtml = '';
        if (col2Orders.length > 0) {
            const rowsHtml = col2Orders.map(ord => {
                const priorityTag = ord.is_project
                    ? `<span style="display: inline-block; background-color: #fef3c7; color: #92400e; border: 1px solid #fcd34d; font-size: 10px; font-weight: 800; padding: 1px 6px; border-radius: 3px; margin-top: 3px;">⭐ CUSTOM PROJECT (${escapeHtml(ord.project_short_refs.join(' / '))})</span>`
                    : `<span style="display: inline-block; background-color: #f1f5f9; color: #475569; border: 1px solid #cbd5e1; font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 3px; margin-top: 3px;">📦 STOCK ORDER</span>`;

                const voltageReminder = ord.voltage_specs && ord.voltage_specs.length > 0
                    ? `<div style="margin-top: 5px; font-size: 11.5px; color: #b45309; background-color: #fffbeb; border-left: 3px solid #f59e0b; padding: 3px 7px;">⚡ <strong>Brazil Electrical Spec:</strong> ${escapeHtml(ord.voltage_specs.join(' / '))} (60Hz)</div>`
                    : '';

                const readyLabel = ord.has_explicit_end_date
                    ? `<strong style="color: #0f172a;">${escapeHtml(ord.fabrication_end_date)}</strong>`
                    : `<span style="color: #b45309; font-weight: 700;">Please confirm date<br><span style="font-size: 10.5px; color: #64748b;">(Est: ${escapeHtml(ord.fabrication_end_date)})</span></span>`;

                return `
                    <tr>
                        <td valign="top" style="padding: 11px 10px; border-bottom: 1px solid #e2e8f0; width: 27%;">
                            <div style="font-weight: 800; font-size: 13px; color: #0f172a; font-family: monospace;">${escapeHtml(ord.invoice_number)}</div>
                            <div style="font-size: 11px; color: #64748b; margin-top: 2px;">PO: ${escapeHtml(ord.po_numbers.join(', '))}</div>
                            ${priorityTag}
                        </td>
                        <td valign="top" style="padding: 11px 10px; border-bottom: 1px solid #e2e8f0; width: 51%;">
                            <div style="margin-bottom: 6px;">${renderCadenceBadge(ord)}</div>
                            ${renderOrderItemsCompact(ord)}
                            ${voltageReminder}
                        </td>
                        <td valign="top" align="right" style="padding: 11px 10px; border-bottom: 1px solid #e2e8f0; width: 22%; font-size: 12px;">
                            ${readyLabel}
                            <div style="font-size: 10.5px; color: #64748b; margin-top: 4px;">Progress: <strong>${ord.progress_pct || 0}%</strong></div>
                        </td>
                    </tr>
                `;
            }).join('');

            col2SectionHtml = `
                <div style="margin-top: 18px;">
                    <div style="background-color: #fffbeb; border: 1px solid #fde68a; border-left: 4px solid #f59e0b; padding: 9px 12px; border-radius: 6px 6px 0 0; font-size: 12.5px; font-weight: 800; color: #92400e;">
                        🏭 ${isPt ? `1. ORDENS EM FABRICAÇÃO (${col2Orders.length})` : `1. ORDERS IN MANUFACTURING (${col2Orders.length}) ${showZh ? '/ 正在生产中的订单' : ''}`}
                    </div>
                    <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e2e8f0; border-top: none; border-collapse: collapse; background-color: #ffffff;">
                        <thead>
                            <tr style="background-color: #f8fafc; font-size: 11px; color: #475569; text-transform: uppercase;">
                                <th align="left" style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Invoice / Ref</th>
                                <th align="left" style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Equipment &amp; Checkpoints</th>
                                <th align="right" style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Cargo Ready Date</th>
                            </tr>
                        </thead>
                        <tbody>${rowsHtml}</tbody>
                    </table>
                </div>
            `;
        }

        // Tabela Seção 2: Coluna 3 (PACKING LIST & PRÉ-EMBARQUE)
        let col3SectionHtml = '';
        if (col3Orders.length > 0) {
            const rows3Html = col3Orders.map(ord => `
                <tr>
                    <td valign="top" style="padding: 11px 10px; border-bottom: 1px solid #e2e8f0; width: 27%;">
                        <div style="font-weight: 800; font-size: 13px; color: #0f172a; font-family: monospace;">${escapeHtml(ord.invoice_number)}</div>
                        <div style="font-size: 11px; color: #64748b;">PO: ${escapeHtml(ord.po_numbers.join(', '))}</div>
                    </td>
                    <td valign="top" style="padding: 11px 10px; border-bottom: 1px solid #e2e8f0; width: 51%;">
                        ${renderOrderItemsCompact(ord)}
                    </td>
                    <td valign="top" align="right" style="padding: 11px 10px; border-bottom: 1px solid #e2e8f0; width: 22%; font-size: 11.5px; color: #be185d; font-weight: 700;">
                        ${ord.packing_list_attached ? 'Confirm ETD / Booking' : 'Upload Final Packing List, CBM &amp; Gross Weight'}
                    </td>
                </tr>
            `).join('');

            col3SectionHtml = `
                <div style="margin-top: 20px;">
                    <div style="background-color: #fdf2f8; border: 1px solid #fbcfe8; border-left: 4px solid #db2777; padding: 9px 12px; border-radius: 6px 6px 0 0; font-size: 12.5px; font-weight: 800; color: #9d174d;">
                        📦 ${isPt ? `2. CARGA PRONTA / PENDENTE PACKING LIST & EMBARQUE (${col3Orders.length})` : `2. READY FOR SHIPMENT — PENDING PACKING LIST / BOOKING (${col3Orders.length}) ${showZh ? '/ 待提供装箱单及出货安排' : ''}`}
                    </div>
                    <table width="100%" cellpadding="0" cellspacing="0" style="border: 1px solid #e2e8f0; border-top: none; border-collapse: collapse; background-color: #ffffff;">
                        <thead>
                            <tr style="background-color: #f8fafc; font-size: 11px; color: #475569; text-transform: uppercase;">
                                <th align="left" style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Invoice / Ref</th>
                                <th align="left" style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Equipment Summary</th>
                                <th align="right" style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Action Needed</th>
                            </tr>
                        </thead>
                        <tbody>${rows3Html}</tbody>
                    </table>
                </div>
            `;
        }

        const ctaBlockHtml = `
            <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 18px 16px; text-align: center; margin: 22px 0 16px 0;">
                <div style="font-size: 13px; color: #166534; font-weight: 700; margin-bottom: 10px;">
                    ${isPt
                        ? 'Clique abaixo para confirmar as datas, informar % de produção ou apontar se falta alguma definição da Tecfag:'
                        : `Please update all ${bundle.totalActiveCount} order(s) in 30 seconds — no password required:`}
                    ${showZh ? '<br><span style="font-size: 12px; color: #15803d;">请点击下方按钮，30秒内一键确认交货日期、生产进度或反馈缺少的资料（无需密码）：</span>' : ''}
                </div>
                <a href="${escapeHtml(portalLink)}" target="_blank" style="display: inline-block; background-color: #16a34a; background: linear-gradient(135deg, #16a34a 0%, #15803d 100%); color: #ffffff; text-decoration: none; font-weight: 800; font-size: 14.5px; padding: 13px 28px; border-radius: 8px; box-shadow: 0 4px 10px rgba(22, 163, 74, 0.25);">
                    ${isPt ? '👉 ATUALIZAR STATUS DOS PEDIDOS (30s)' : `👉 UPDATE PRODUCTION STATUS NOW ${showZh ? '/ 点击更新订单进度' : ''}`}
                </a>
            </div>
        `;

        const html = `
            <div style="font-family: 'Segoe UI', Arial, Helvetica, sans-serif; background-color: #f1f5f9; padding: 24px 12px; color: #1e293b;">
                <div style="max-width: 720px; margin: 0 auto; background-color: #ffffff; border-radius: 10px; border: 1px solid #cbd5e1; overflow: hidden; box-shadow: 0 4px 14px rgba(15, 23, 42, 0.07);">
                    <div style="background-color: #0f172a; background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%); padding: 20px 24px; color: #ffffff; border-bottom: 4px solid #f59e0b;">
                        <table width="100%" cellpadding="0" cellspacing="0">
                            <tr>
                                <td valign="top">
                                    ${headerLogoHtml}
                                    <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #fcd34d; font-weight: 800;">
                                        ${isPt ? 'FOLLOW-UP SEMANAL DE PRODUÇÃO & EMBARQUE' : 'WEEKLY PRODUCTION &amp; PRE-SHIPMENT FOLLOW-UP'}
                                    </div>
                                    <div style="font-size: 19px; font-weight: 800; margin-top: 4px; color: #ffffff;">
                                        ${escapeHtml(sup.name)}
                                    </div>
                                </td>
                                <td align="right" valign="top">
                                    <span style="display: inline-block; background-color: #f59e0b; color: #0f172a; font-size: 11.5px; font-weight: 800; padding: 5px 11px; border-radius: 6px;">
                                        ${bundle.totalActiveCount} ACTIVE ORDER${bundle.totalActiveCount === 1 ? '' : 'S'}
                                    </span>
                                    <div style="font-size: 11px; color: #94a3b8; margin-top: 6px;">
                                        Date: ${brNow.enDateFormatted}
                                    </div>
                                </td>
                            </tr>
                        </table>
                    </div>

                    <div style="padding: 22px 24px;">
                        ${testBannerHtml}

                        <p style="font-size: 14px; color: #0f172a; margin: 0 0 8px 0;">
                            ${isPt ? `Olá <strong>${escapeHtml(contactGreeting)}</strong>,` : `Dear <strong>${escapeHtml(contactGreeting)}</strong>,`}
                        </p>
                        <p style="font-size: 13.5px; color: #334155; line-height: 1.55; margin: 0;">
                            ${isPt
                                ? 'Por gentileza, atualize até sexta-feira a previsão atual dos pedidos abaixo, indicando se o cronograma está mantido ou se há alguma pendência/amostra faltando da parte da Tecfag.'
                                : 'Could you please share a quick weekly status update on our active order(s) below? Kindly confirm the <strong>Estimated Cargo Ready Date</strong>, current manufacturing stage, and let us know if <strong>anything is missing from Tecfag</strong> (samples, 60Hz voltage confirmation, drawings, or shipping docs).'}
                        </p>
                        ${showZh ? `<p style="font-size: 12.5px; color: #64748b; margin: 6px 0 0 0;">烦请确认以下在产/待出货订单的最新<strong>预计完工日期（CRD）</strong>及当前进度；如需我方补充任何确认信息（如60Hz电压、样品、图纸等），请一并勾选告知。</p>` : ''}

                        ${ctaBlockHtml}
                        ${col2SectionHtml}
                        ${col3SectionHtml}

                        ${buildOfficialSignatureFooterHtml(isPt)}
                    </div>

                    <div style="background-color: #f8fafc; padding: 12px 24px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #64748b; text-align: center;">
                        <strong>Grupo Tecfag • Supply Chain &amp; Industrial Engineering</strong> • Brazil • www.tecfag.com.br
                    </div>
                </div>
            </div>
        `;

        const toList = testRecipientEmail ? [testRecipientEmail.trim().toLowerCase()] : realToList;
        const ccList = testRecipientEmail ? [] : realCcList;

        return {
            subject,
            html,
            toList,
            ccList,
            toStr: toList.join(', '),
            ccStr: ccList.join(', '),
            realToStr: realToList.join(', '),
            realCcStr: realCcList.join(', ')
        };
    }

    /**
     * Dispara um e-mail (Onboarding ou Weekly Follow-up) para 1 fornecedor (ou e-mail de teste isolado)
     */
    async function dispatchSupplierEmail(bundle, settings, { mode = 'WEEKLY', triggerType = 'MANUAL_SINGLE', batchId = null, transporter = null, testRecipientEmail = null } = {}) {
        const sup = bundle.supplier;
        const payload = mode === 'ONBOARDING'
            ? buildSupplierOnboardingEmailPayload(bundle, settings, { testRecipientEmail })
            : buildSupplierWeeklyFollowupEmailPayload(bundle, settings, { testRecipientEmail });

        const nowIso = new Date().toISOString();
        const bId = batchId || `${mode}-${Date.now()}`;
        const invoicesSummary = bundle.orders.map(o => o.invoice_number || o.po_number).join(', ').slice(0, 240);

        if (payload.toList.length === 0) {
            await dbRun(`
                INSERT INTO supplier_followup_logs
                (batch_id, trigger_type, supplier_id, supplier_name, orders_count, invoices_summary, to_emails, cc_emails, status, error_message, sent_at)
                VALUES (?, ?, ?, ?, ?, ?, '', '', 'SKIPPED_NO_EMAIL', 'Fornecedor sem e-mail principal cadastrado', ?)
            `, [bId, triggerType, sup.id, sup.name, bundle.totalActiveCount, invoicesSummary, nowIso]);
            return { ok: false, skipped: true, reason: 'Fornecedor não possui e-mail cadastrado.', payload };
        }

        const activeTransporter = transporter || createSmtpTransporter();
        if (!activeTransporter) {
            await dbRun(`
                INSERT INTO supplier_followup_logs
                (batch_id, trigger_type, supplier_id, supplier_name, orders_count, invoices_summary, to_emails, cc_emails, status, error_message, sent_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SKIPPED_NO_SMTP', 'SMTP não configurado neste ambiente local (ativo no Render)', ?)
            `, [bId, triggerType, sup.id, sup.name, bundle.totalActiveCount, invoicesSummary, payload.toStr, payload.ccStr, nowIso]);
            return { ok: false, skipped: true, reason: 'Servidor SMTP não configurado localmente (.env). Em produção no Render o envio ocorre normalmente.', payload };
        }

        try {
            const hasLogo = fs.existsSync(HEADER_LOGO_PATH);
            const rawSmtpAddr = extractCleanEmails(process.env.SMTP_USER || process.env.EMAIL_FROM || '')[0] || process.env.SMTP_USER;
            const supplierFromHeader = /^gilson@tecfag\.com\.br$/i.test(String(rawSmtpAddr || '').trim())
                ? `"Gilson Jose Donato - Grupo Tecfag" <${rawSmtpAddr}>`
                : (process.env.EMAIL_FROM || `"Grupo Tecfag - Supply Chain" <${rawSmtpAddr}>`);
            const plainTextFallback = [
                `Dear ${sup.contact_person || sup.name},`,
                '',
                'This is an official production follow-up message from Grupo Tecfag (Brazil).',
                invoicesSummary ? `Active Orders / Invoices: ${invoicesSummary}` : '',
                `Official Supplier Portal Link: ${sup.portal_url || ''}`,
                '',
                'Best regards,',
                'Gilson Jose Donato & Fernando Mendes',
                'Grupo Tecfag - Supply Chain & Engineering'
            ].filter(Boolean).join('\n');

            // Sem cabeçalho Reply-To divergente: From e destinatário de resposta ficam 100% idênticos,
            // evitando falsos positivos de anti-phishing/BEC em provedores corporativos chineses (ex.: 263.net / Exmail).
            // Fernando e Gilson permanecem garantidos em CC obrigatório (payload.ccStr).
            await activeTransporter.sendMail({
                from: supplierFromHeader,
                to: payload.toStr,
                cc: payload.ccStr || undefined,
                subject: payload.subject,
                text: plainTextFallback,
                html: payload.html,
                attachments: hasLogo ? [{
                    filename: 'logo_tecfag.png',
                    path: HEADER_LOGO_PATH,
                    cid: 'tecfag_header_logo'
                }] : undefined
            });

            await dbRun(`
                INSERT INTO supplier_followup_logs
                (batch_id, trigger_type, supplier_id, supplier_name, orders_count, invoices_summary, to_emails, cc_emails, status, error_message, sent_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SENT', NULL, ?)
            `, [bId, triggerType, sup.id, sup.name, bundle.totalActiveCount, invoicesSummary, payload.toStr, payload.ccStr, nowIso]);

            // Se foi disparo REAL (não teste), atualizar carimbo de onboarding ou último follow-up
            if (!testRecipientEmail) {
                if (mode === 'ONBOARDING') {
                    await dbRun('UPDATE stock_suppliers SET onboarding_sent_at = ? WHERE id = ?', [nowIso, sup.id]);
                } else {
                    await dbRun('UPDATE stock_suppliers SET last_followup_sent_at = ? WHERE id = ?', [nowIso, sup.id]);
                }
            }

            return { ok: true, sent: true, payload };
        } catch (err) {
            await dbRun(`
                INSERT INTO supplier_followup_logs
                (batch_id, trigger_type, supplier_id, supplier_name, orders_count, invoices_summary, to_emails, cc_emails, status, error_message, sent_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ERROR', ?, ?)
            `, [bId, triggerType, sup.id, sup.name, bundle.totalActiveCount, invoicesSummary, payload.toStr, payload.ccStr, err.message, nowIso]);
            return { ok: false, error: err.message, payload };
        }
    }

    /**
     * Dispara o lote semanal consolidado para todos os fornecedores elegíveis (com ordens nas Colunas 2/3)
     */
    async function dispatchAllEligibleSupplierFollowups({ triggerType = 'AUTO_WEEKLY' } = {}) {
        if (isSupplierBatchRunning) {
            return { ok: false, alreadyRunning: true, message: 'Já existe um lote de fornecedores em andamento.' };
        }
        isSupplierBatchRunning = true;
        const batchId = `SUPBATCH-${Date.now()}`;

        try {
            const st = await getSupplierFollowupSettings();
            const includeCol3 = Number(st.include_col3_docs) !== 0;
            const requireOnboarding = Number(st.require_onboarding_first) !== 0;
            const workspace = await loadSupplierFollowupWorkspace({ includeCol3 });

            const eligible = workspace.suppliers.filter(b => {
                if (!b.isEligibleForWeekly) return false;
                if (requireOnboarding && triggerType === 'AUTO_WEEKLY' && !b.supplier.onboarding_sent_at) {
                    return false; // Trava de segurança: não dispara automático para quem ainda não recebeu o e-mail explicativo!
                }
                return true;
            });

            const transporter = createSmtpTransporter();
            let sentCount = 0;
            let skippedCount = 0;
            let errorCount = 0;
            const results = [];

            for (let i = 0; i < eligible.length; i++) {
                const bundle = eligible[i];
                const r = await dispatchSupplierEmail(bundle, st, {
                    mode: 'WEEKLY',
                    triggerType,
                    batchId,
                    transporter
                });
                if (r.sent) sentCount++;
                else if (r.skipped) skippedCount++;
                else errorCount++;

                results.push({
                    supplier_id: bundle.supplier.id,
                    supplier_name: bundle.supplier.name,
                    orders_count: bundle.totalActiveCount,
                    to: r.payload.toStr,
                    ok: r.ok,
                    reason: r.reason || r.error || null
                });

                if (transporter && i < eligible.length - 1) {
                    await new Promise(res => setTimeout(res, 2000));
                }
            }

            return {
                ok: true,
                batchId,
                totalEligibleSuppliers: eligible.length,
                sentCount,
                skippedCount,
                errorCount,
                smtpConfigured: !!transporter,
                results
            };
        } finally {
            isSupplierBatchRunning = false;
        }
    }

    /**
     * Inicialização de Schema + Migração Idempotente dos 9 Fornecedores Validados na Planilha
     */
    async function initSupplierUpdatesSchema() {
        // Colunas novas em stock_suppliers
        const supCols = [
            "ALTER TABLE stock_suppliers ADD COLUMN cc_emails TEXT",
            "ALTER TABLE stock_suppliers ADD COLUMN wechat_id TEXT",
            "ALTER TABLE stock_suppliers ADD COLUMN preferred_lang TEXT DEFAULT 'EN+ZH'",
            "ALTER TABLE stock_suppliers ADD COLUMN aliases TEXT",
            "ALTER TABLE stock_suppliers ADD COLUMN auto_followup_enabled INTEGER DEFAULT 0",
            "ALTER TABLE stock_suppliers ADD COLUMN portal_token TEXT",
            "ALTER TABLE stock_suppliers ADD COLUMN onboarding_sent_at TEXT",
            "ALTER TABLE stock_suppliers ADD COLUMN last_followup_sent_at TEXT",
            "ALTER TABLE stock_suppliers ADD COLUMN last_portal_response_at TEXT"
        ];
        for (const sql of supCols) {
            await dbRun(sql).catch(() => {});
        }

        // Colunas novas em stock_orders
        const ordCols = [
            "ALTER TABLE stock_orders ADD COLUMN supplier_progress_pct INTEGER DEFAULT 0",
            "ALTER TABLE stock_orders ADD COLUMN supplier_blocker_code TEXT DEFAULT 'NONE'",
            "ALTER TABLE stock_orders ADD COLUMN supplier_blocker_note TEXT",
            "ALTER TABLE stock_orders ADD COLUMN last_supplier_update_at TEXT",
            "ALTER TABLE stock_orders ADD COLUMN exclude_from_followup INTEGER DEFAULT 0"
        ];
        for (const sql of ordCols) {
            await dbRun(sql).catch(() => {});
        }

        await dbRun(`
            CREATE TABLE IF NOT EXISTS supplier_followup_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                enabled INTEGER DEFAULT 0,
                day_of_week INTEGER DEFAULT 3,
                send_time TEXT DEFAULT '20:00',
                fixed_cc_emails TEXT,
                include_col3_docs INTEGER DEFAULT 1,
                require_onboarding_first INTEGER DEFAULT 1,
                last_auto_week_key TEXT,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS supplier_followup_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                batch_id TEXT,
                trigger_type TEXT,
                supplier_id INTEGER,
                supplier_name TEXT,
                orders_count INTEGER DEFAULT 0,
                invoices_summary TEXT,
                to_emails TEXT,
                cc_emails TEXT,
                status TEXT,
                error_message TEXT,
                sent_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await dbRun(`
            CREATE TABLE IF NOT EXISTS supplier_portal_submissions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                supplier_id INTEGER,
                supplier_name TEXT,
                order_id INTEGER,
                po_number TEXT,
                invoice_number TEXT,
                project_code TEXT,
                prev_ready_date TEXT,
                new_ready_date TEXT,
                slippage_days INTEGER DEFAULT 0,
                progress_pct INTEGER DEFAULT 0,
                blocker_code TEXT DEFAULT 'NONE',
                supplier_remarks TEXT,
                ai_sanitized_pt_note TEXT,
                files_json TEXT,
                submitted_ip TEXT,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await getSupplierFollowupSettings();

        // Migração única e idempotente dos 9 fornecedores da planilha (por nome normalizado, compatível com local e Render!)
        const migKey = 'sync_verified_suppliers_xlsx_v1';
        const alreadySynced = await dbGet('SELECT name FROM system_migrations WHERE name = ?', [migKey]).catch(() => null);
        if (!alreadySynced) {
            const existingSuppliers = await dbAll('SELECT * FROM stock_suppliers');

            for (const v of VERIFIED_SPREADSHEET_SUPPLIERS) {
                const found = existingSuppliers.find(es => {
                    const n = normalizeStr(`${es.name} ${es.aliases || ''}`);
                    return v.matchTokens.some(tok => n.includes(normalizeStr(tok)));
                });

                if (found) {
                    const tok = found.portal_token || crypto.randomBytes(18).toString('hex');
                    await dbRun(`
                        UPDATE stock_suppliers
                        SET contact_person = ?,
                            contact_email = ?,
                            cc_emails = ?,
                            aliases = ?,
                            preferred_lang = ?,
                            lead_time_fabrication_days = COALESCE(?, lead_time_fabrication_days),
                            auto_followup_enabled = ?,
                            portal_token = ?
                        WHERE id = ?
                    `, [
                        v.contact_person,
                        v.contact_email,
                        v.cc_emails,
                        v.aliases,
                        v.preferred_lang,
                        v.lead_time_fabrication_days,
                        v.auto_followup_enabled,
                        tok,
                        found.id
                    ]);
                } else {
                    const tok = crypto.randomBytes(18).toString('hex');
                    await dbRun(`
                        INSERT INTO stock_suppliers
                        (name, country, currency, lead_time_fabrication_days, lead_time_sea_days, lead_time_port_days, lead_time_warehouse_days,
                         payment_terms_type, contact_person, contact_email, cc_emails, aliases, preferred_lang, auto_followup_enabled, portal_token, created_at)
                        VALUES (?, ?, 'USD', ?, 35, 15, 3, '30_70_BL_COPY', ?, ?, ?, ?, ?, ?, ?, ?)
                    `, [
                        v.canonicalName,
                        v.country,
                        v.lead_time_fabrication_days,
                        v.contact_person,
                        v.contact_email,
                        v.cc_emails,
                        v.aliases,
                        v.preferred_lang,
                        v.auto_followup_enabled,
                        tok,
                        new Date().toISOString()
                    ]);
                }
            }

            // Garantir que ordens reais com supplier_id NULL mas nome válido (ex: Order ID=53 Brother, Order ID=42 Foshan Vgopack) recebam seu supplier_id
            const updatedSuppliers = await dbAll('SELECT * FROM stock_suppliers');
            const unlinkedOrders = await dbAll(`SELECT id, supplier_name, invoice_number FROM stock_orders WHERE supplier_id IS NULL AND supplier_name IS NOT NULL`);
            for (const uo of unlinkedOrders) {
                const sNorm = normalizeStr(uo.supplier_name);
                if (!sNorm || sNorm === 'fornecedor internacional') continue;
                if (/^PI-PRJ/i.test(String(uo.invoice_number || ''))) continue;
                const matchSup = updatedSuppliers.find(s => doesSupplierMatchName(s, uo.supplier_name));
                if (matchSup) {
                    await dbRun('UPDATE stock_orders SET supplier_id = ? WHERE id = ?', [matchSup.id, uo.id]);
                }
            }

            await dbRun('INSERT OR IGNORE INTO system_migrations (name, applied_at) VALUES (?, ?)', [migKey, new Date().toISOString()]).catch(() => {});
            console.log('[SUPPLIER UPDATES] 9 fornecedores validados da planilha sincronizados com sucesso!');
        }

        // Garantir coluna client_weekly_note em projects e limpeza estética do apelido "(Amy Machinery)" no nome oficial da Foshan Vgopack
        await dbRun('ALTER TABLE projects ADD COLUMN client_weekly_note TEXT').catch(() => {});
        await dbRun(
            `UPDATE stock_suppliers SET name = 'Foshan Vgopack Machinery Co., Ltd.' WHERE name = 'Foshan Vgopack Machinery Co., Ltd. (Amy Machinery)'`
        ).catch(() => {});
    }

    /**
     * Verificador de agendamento automático a cada 60 segundos (só roda quando settings.enabled === 1)
     */
    async function checkSupplierScheduleTick() {
        try {
            if (isSupplierBatchRunning) return;
            const st = await getSupplierFollowupSettings();
            if (!st || Number(st.enabled) !== 1) return;

            const br = getBrazilNowParts();
            const targetDay = parseInt(st.day_of_week, 10);
            if (br.dayOfWeek !== (isNaN(targetDay) ? 3 : targetDay)) return;

            const [hStr, mStr] = String(st.send_time || '20:00').split(':');
            const targetMin = (parseInt(hStr, 10) || 20) * 60 + (parseInt(mStr, 10) || 0);
            if (br.minutesOfDay < targetMin || br.minutesOfDay > targetMin + 240) return;

            if (st.last_auto_week_key === br.dateKey) return;

            const lock = await dbRun(
                'UPDATE supplier_followup_settings SET last_auto_week_key = ?, updated_at = ? WHERE id = 1 AND (last_auto_week_key IS NULL OR last_auto_week_key != ?)',
                [br.dateKey, new Date().toISOString(), br.dateKey]
            );
            if (!lock || lock.changes === 0) return;

            console.log(`[SUPPLIER UPDATES] Disparando rotina semanal automática (${br.dateKey} ${br.hhmm} BRT)...`);
            await dispatchAllEligibleSupplierFollowups({ triggerType: 'AUTO_WEEKLY' });
        } catch (err) {
            console.error('[SUPPLIER UPDATES SCHEDULER ERROR]:', err.message);
        }
    }

    setTimeout(() => {
        initSupplierUpdatesSchema()
            .then(() => {
                setInterval(checkSupplierScheduleTick, 60 * 1000);
            })
            .catch(err => console.error('[SUPPLIER UPDATES INIT ERROR]:', err));
    }, 1800);

    // =========================================================================
    // PERMISSÃO ADMINISTRATIVA INTERNA
    // =========================================================================
    function requireSupplierManagePermission(req, res, next) {
        const role = req.user ? req.user.role : '';
        const allowed = ['ALL', 'GERENTE', 'DIRETOR', 'ENGENHARIA', 'COMPRAS'];
        if (!req.user || !allowed.includes(role)) {
            return res.status(403).json({ error: 'Permissão restrita a Compras, Engenharia, Gerência ou Diretoria.' });
        }
        next();
    }

    // =========================================================================
    // ENDPOINTS ADMINISTRATIVOS (/api/supplier-updates/*)
    // =========================================================================

    // 1. Visão Geral Completa (Fornecedores, Pedidos nas Colunas 2 e 3, Quarentena da Blindagem, Logs e Respostas do Portal)
    app.get('/api/supplier-updates/overview', authenticateToken, async (req, res) => {
        try {
            const st = await getSupplierFollowupSettings();
            const workspace = await loadSupplierFollowupWorkspace({ includeCol3: Number(st.include_col3_docs) !== 0 });
            const [logs, submissions] = await Promise.all([
                dbAll('SELECT * FROM supplier_followup_logs ORDER BY id DESC LIMIT 50'),
                dbAll('SELECT * FROM supplier_portal_submissions ORDER BY id DESC LIMIT 40')
            ]);

            // Calcular Scorecard de Pontualidade por fornecedor a partir das submissões
            const allSubs = await dbAll('SELECT supplier_id, slippage_days FROM supplier_portal_submissions');
            const scoreBySup = {};
            allSubs.forEach(s => {
                if (!scoreBySup[s.supplier_id]) scoreBySup[s.supplier_id] = { updates: 0, totalSlippage: 0 };
                scoreBySup[s.supplier_id].updates++;
                scoreBySup[s.supplier_id].totalSlippage += (Number(s.slippage_days) || 0);
            });

            const enrichedSuppliers = workspace.suppliers.map(b => {
                const sc = scoreBySup[b.supplier.id] || { updates: 0, totalSlippage: 0 };
                return {
                    ...b,
                    scorecard: {
                        updates_count: sc.updates,
                        avg_slippage_days: sc.updates > 0 ? Math.round((sc.totalSlippage / sc.updates) * 10) / 10 : 0
                    }
                };
            });

            const smtpConfigured = !!(process.env.SMTP_HOST && process.env.SMTP_HOST !== 'smtp.exemplo.com' && process.env.SMTP_USER);

            res.json({
                settings: st,
                smtpConfigured,
                serverBrazilTime: getBrazilNowParts(),
                suppliers: enrichedSuppliers,
                quarantinedOrders: workspace.quarantinedOrders,
                logs,
                submissions
            });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao carregar painel de follow-up de fornecedores: ' + err.message });
        }
    });

    // 2. Salvar Configurações de Agendamento Semanal
    app.put('/api/supplier-updates/settings', authenticateToken, requireSupplierManagePermission, async (req, res) => {
        const { enabled, day_of_week, send_time, fixed_cc_emails, include_col3_docs, require_onboarding_first } = req.body || {};
        try {
            const cur = await getSupplierFollowupSettings();
            const nextEnabled = enabled !== undefined ? (Number(enabled) ? 1 : 0) : cur.enabled;
            const nextDay = day_of_week !== undefined ? Math.max(0, Math.min(6, parseInt(day_of_week, 10) || 0)) : cur.day_of_week;
            const nextTime = (send_time && /^\d{2}:\d{2}$/.test(String(send_time).trim())) ? String(send_time).trim() : cur.send_time;
            const nextCc = fixed_cc_emails !== undefined ? String(fixed_cc_emails).trim() : cur.fixed_cc_emails;
            const nextCol3 = include_col3_docs !== undefined ? (Number(include_col3_docs) ? 1 : 0) : cur.include_col3_docs;
            const nextReqOnb = require_onboarding_first !== undefined ? (Number(require_onboarding_first) ? 1 : 0) : cur.require_onboarding_first;

            await dbRun(`
                UPDATE supplier_followup_settings
                SET enabled = ?, day_of_week = ?, send_time = ?, fixed_cc_emails = ?, include_col3_docs = ?, require_onboarding_first = ?, updated_at = ?
                WHERE id = 1
            `, [nextEnabled, nextDay, nextTime, nextCc, nextCol3, nextReqOnb, new Date().toISOString()]);

            res.json({ success: true, settings: await getSupplierFollowupSettings() });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao salvar configurações: ' + err.message });
        }
    });

    // 3. Editar Dados de Follow-up de um Fornecedor (E-mail, CC, Contato, WeChat, Idioma, Aliases, Ativo/Inativo)
    app.put('/api/supplier-updates/suppliers/:id', authenticateToken, requireSupplierManagePermission, async (req, res) => {
        const supId = parseInt(req.params.id, 10);
        if (!supId) return res.status(400).json({ error: 'ID de fornecedor inválido.' });
        try {
            const existing = await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [supId]);
            if (!existing) return res.status(404).json({ error: 'Fornecedor não encontrado.' });

            const b = req.body || {};
            const nextContact = b.contact_person !== undefined ? String(b.contact_person).trim() : existing.contact_person;
            const nextEmail = b.contact_email !== undefined ? extractCleanEmails(b.contact_email).join(', ') : existing.contact_email;
            const nextCc = b.cc_emails !== undefined ? extractCleanEmails(b.cc_emails).join(', ') : existing.cc_emails;
            const nextWechat = b.wechat_id !== undefined ? String(b.wechat_id).trim() : existing.wechat_id;
            const nextLang = b.preferred_lang !== undefined ? String(b.preferred_lang).trim().toUpperCase() : (existing.preferred_lang || 'EN+ZH');
            const nextAliases = b.aliases !== undefined ? String(b.aliases).trim() : existing.aliases;
            const nextAuto = b.auto_followup_enabled !== undefined ? (Number(b.auto_followup_enabled) ? 1 : 0) : existing.auto_followup_enabled;
            const nextFabDays = b.lead_time_fabrication_days !== undefined ? (parseInt(b.lead_time_fabrication_days, 10) || existing.lead_time_fabrication_days) : existing.lead_time_fabrication_days;

            await dbRun(`
                UPDATE stock_suppliers
                SET contact_person = ?, contact_email = ?, cc_emails = ?, wechat_id = ?, preferred_lang = ?, aliases = ?, auto_followup_enabled = ?, lead_time_fabrication_days = ?
                WHERE id = ?
            `, [nextContact, nextEmail, nextCc, nextWechat, nextLang, nextAliases, nextAuto, nextFabDays, supId]);

            res.json({ success: true, supplier: await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [supId]) });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao atualizar fornecedor: ' + err.message });
        }
    });

    // 4. Pré-visualizar HTML exato do E-mail (mode = 'ONBOARDING' ou 'WEEKLY')
    app.get('/api/supplier-updates/preview/:supplierId', authenticateToken, async (req, res) => {
        try {
            const supId = parseInt(req.params.supplierId, 10);
            const mode = String(req.query.mode || 'WEEKLY').toUpperCase() === 'ONBOARDING' ? 'ONBOARDING' : 'WEEKLY';
            const st = await getSupplierFollowupSettings();
            const workspace = await loadSupplierFollowupWorkspace({ includeCol3: Number(st.include_col3_docs) !== 0 });
            const bundle = workspace.suppliers.find(b => Number(b.supplier.id) === supId);
            if (!bundle) return res.status(404).json({ error: 'Fornecedor não encontrado.' });

            const payload = mode === 'ONBOARDING'
                ? buildSupplierOnboardingEmailPayload(bundle, st, { forBrowserPreview: true })
                : buildSupplierWeeklyFollowupEmailPayload(bundle, st, { forBrowserPreview: true });

            res.json({
                supplier_id: bundle.supplier.id,
                supplier_name: bundle.supplier.name,
                portal_url: bundle.supplier.portal_url,
                mode,
                orders_count: bundle.totalActiveCount,
                ...payload
            });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao gerar preview: ' + err.message });
        }
    });

    // 5. Disparar E-mail de um Fornecedor (Suporta mode='ONBOARDING'|'WEEKLY' e test_to='gilson@tecfag.com.br' 100% isolado!)
    app.post('/api/supplier-updates/send/:supplierId', authenticateToken, requireSupplierManagePermission, async (req, res) => {
        try {
            const supId = parseInt(req.params.supplierId, 10);
            const mode = String((req.body && req.body.mode) || 'WEEKLY').toUpperCase() === 'ONBOARDING' ? 'ONBOARDING' : 'WEEKLY';
            const rawTestTo = (req.body && req.body.test_to) ? extractCleanEmails(req.body.test_to)[0] : null;
            if (req.body && req.body.test_to && !rawTestTo) {
                return res.status(400).json({ error: 'Informe um e-mail de teste válido.' });
            }

            const st = await getSupplierFollowupSettings();
            const workspace = await loadSupplierFollowupWorkspace({ includeCol3: Number(st.include_col3_docs) !== 0 });
            const bundle = workspace.suppliers.find(b => Number(b.supplier.id) === supId);
            if (!bundle) return res.status(404).json({ error: 'Fornecedor não encontrado.' });

            if (mode === 'WEEKLY' && bundle.totalActiveCount === 0 && !rawTestTo) {
                return res.status(400).json({ error: 'Este fornecedor não possui pedidos ativos nas Colunas 2 ou 3 no momento.' });
            }

            const triggerType = rawTestTo
                ? (mode === 'ONBOARDING' ? 'TEST_ONBOARDING' : 'TEST_WEEKLY')
                : (mode === 'ONBOARDING' ? 'ONBOARDING' : 'MANUAL_SINGLE');

            const result = await dispatchSupplierEmail(bundle, st, {
                mode,
                triggerType,
                testRecipientEmail: rawTestTo || null
            });

            res.json(result);
        } catch (err) {
            res.status(500).json({ error: 'Erro ao enviar e-mail: ' + err.message });
        }
    });

    // 6. Disparar Lote Semanal Manual Agora (somente fornecedores ativos com ordens nas Colunas 2/3)
    app.post('/api/supplier-updates/send-all-weekly-now', authenticateToken, requireSupplierManagePermission, async (req, res) => {
        try {
            const summary = await dispatchAllEligibleSupplierFollowups({ triggerType: 'MANUAL_BATCH' });
            res.json(summary);
        } catch (err) {
            res.status(500).json({ error: 'Erro ao disparar lote de fornecedores: ' + err.message });
        }
    });

    // 6B. Disparar Lote do E-mail Explicativo de Apresentação (Onboarding) para os fornecedores ativos com e-mail válido
    app.post('/api/supplier-updates/send-all-onboarding-now', authenticateToken, requireSupplierManagePermission, async (req, res) => {
        if (isSupplierBatchRunning) {
            return res.status(409).json({ error: 'Já existe um lote de envio em andamento.' });
        }
        isSupplierBatchRunning = true;
        const batchId = `ONBBATCH-${Date.now()}`;
        try {
            const onlyPending = !(req.body && req.body.resend_all === true);
            const st = await getSupplierFollowupSettings();
            const workspace = await loadSupplierFollowupWorkspace({ includeCol3: Number(st.include_col3_docs) !== 0 });

            const targets = workspace.suppliers.filter(b => {
                if (!b.hasValidEmail || Number(b.supplier.auto_followup_enabled) !== 1) return false;
                if (onlyPending && b.supplier.onboarding_sent_at) return false;
                return true;
            });

            const transporter = createSmtpTransporter();
            let sentCount = 0;
            let skippedCount = 0;
            let errorCount = 0;
            const results = [];

            for (let i = 0; i < targets.length; i++) {
                const bundle = targets[i];
                const r = await dispatchSupplierEmail(bundle, st, {
                    mode: 'ONBOARDING',
                    triggerType: 'ONBOARDING',
                    batchId,
                    transporter
                });
                if (r.sent) sentCount++;
                else if (r.skipped) skippedCount++;
                else errorCount++;

                results.push({
                    supplier_id: bundle.supplier.id,
                    supplier_name: bundle.supplier.name,
                    to: r.payload.toStr,
                    ok: r.ok,
                    reason: r.reason || r.error || null
                });

                if (transporter && i < targets.length - 1) {
                    await new Promise(resolve => setTimeout(resolve, 2000));
                }
            }

            res.json({
                ok: true,
                batchId,
                totalTargets: targets.length,
                sentCount,
                skippedCount,
                errorCount,
                smtpConfigured: !!transporter,
                results
            });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao disparar e-mails explicativos: ' + err.message });
        } finally {
            isSupplierBatchRunning = false;
        }
    });

    // 7. Gerar Mensagem Curta Formatada para Cobrança Rápida via WeChat / WhatsApp
    app.get('/api/supplier-updates/wechat-text/:supplierId', authenticateToken, async (req, res) => {
        try {
            const supId = parseInt(req.params.supplierId, 10);
            const st = await getSupplierFollowupSettings();
            const workspace = await loadSupplierFollowupWorkspace({ includeCol3: Number(st.include_col3_docs) !== 0 });
            const bundle = workspace.suppliers.find(b => Number(b.supplier.id) === supId);
            if (!bundle) return res.status(404).json({ error: 'Fornecedor não encontrado.' });

            const sup = bundle.supplier;
            const greeting = sup.contact_person && !/sales dept/i.test(sup.contact_person) ? sup.contact_person : 'Team';
            const invList = bundle.orders.map(o => `• ${o.invoice_number} (${o.stage === 'PACKING_LIST_EMBARQUE' ? 'Pending Packing List' : 'In Production'})`).join('\n');

            const text = sup.preferred_lang === 'PT'
                ? `Olá ${greeting}, tudo bem? Aqui é do Grupo Tecfag.\nPor gentileza, poderia confirmar em 30 segundos a previsão atualizada do(s) nosso(s) pedido(s) pelo link oficial abaixo?\n\n${invList || '• Pedidos ativos'}\n\n👉 Link direto (sem senha): ${sup.portal_url}`
                : `Hi ${greeting}! Hope you are doing well. This is Tecfag Group (Brazil).\nCould you please take 30 seconds to confirm the latest Cargo Ready Date / production status for our active order(s) using your dedicated link below?\n\n${invList || '• Active Orders'}\n\n👉 Quick 1-Click Update (no password / 30秒快速更新): ${sup.portal_url}\nThank you!`;

            res.json({
                supplier_name: sup.name,
                wechat_id: sup.wechat_id || '',
                portal_url: sup.portal_url,
                text
            });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao gerar mensagem WeChat: ' + err.message });
        }
    });

    // 8. Pausar / Retomar uma Ordem específica da cobrança de fornecedores
    app.put('/api/supplier-updates/orders/:orderId/exclude', authenticateToken, requireSupplierManagePermission, async (req, res) => {
        const orderId = parseInt(req.params.orderId, 10);
        const exclude = req.body && Number(req.body.exclude) ? 1 : 0;
        if (!orderId) return res.status(400).json({ error: 'ID da ordem inválido.' });
        try {
            await dbRun('UPDATE stock_orders SET exclude_from_followup = ? WHERE id = ?', [exclude, orderId]);
            res.json({ success: true, order_id: orderId, exclude_from_followup: exclude });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao alterar exclusão da ordem: ' + err.message });
        }
    });

    // =========================================================================
    // PORTAL PÚBLICO MAGIC LINK (SEM SENHA, EN+ZH / EN / PT, MOBILE & WECHAT)
    // =========================================================================

    app.get('/supplier-portal/:token', async (req, res) => {
        try {
            const token = String(req.params.token || '').trim();
            if (!token || token.length < 16) {
                return res.status(404).send('Invalid or expired Tecfag Portal link.');
            }
            const isPreview = req.query.preview === '1';
            const st = await getSupplierFollowupSettings();
            const workspace = await loadSupplierFollowupWorkspace({ includeCol3: true });
            const bundle = workspace.suppliers.find(b => b.supplier.portal_token === token);
            if (!bundle) {
                return res.status(404).send('Invalid or expired Tecfag Supplier Portal link.');
            }

            const sup = bundle.supplier;
            const isPt = String(sup.preferred_lang || '').toUpperCase() === 'PT';

            const ordersJsonSafe = JSON.stringify(bundle.orders).replace(/</g, '\\u003c');

            const html = `<!DOCTYPE html>
<html lang="${isPt ? 'pt-BR' : 'en'}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Tecfag Group • Supplier Production Portal (${escapeHtml(sup.name)})</title>
    <style>
        * { box-sizing: border-box; }
        body {
            margin: 0;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
            background: #0f172a;
            color: #f8fafc;
            line-height: 1.5;
        }
        .topbar {
            background: linear-gradient(135deg, #090d16 0%, #1e293b 100%);
            border-bottom: 3px solid #dc2626;
            padding: 18px 20px;
        }
        .topbar-inner {
            max-width: 880px;
            margin: 0 auto;
            display: flex;
            justify-content: space-between;
            align-items: center;
            flex-wrap: wrap;
            gap: 12px;
        }
        .container {
            max-width: 880px;
            margin: 22px auto 50px auto;
            padding: 0 16px;
        }
        .preview-banner {
            background: rgba(37, 99, 235, 0.2);
            border: 1px dashed #60a5fa;
            border-left: 4px solid #3b82f6;
            color: #dbeafe;
            padding: 12px 16px;
            border-radius: 8px;
            margin-bottom: 18px;
            font-size: 13px;
        }
        .order-card {
            background: #1e293b;
            border: 1px solid rgba(255,255,255,0.1);
            border-left: 4px solid #f59e0b;
            border-radius: 10px;
            padding: 18px;
            margin-bottom: 18px;
            box-shadow: 0 8px 20px rgba(0,0,0,0.25);
        }
        .order-card.col3 { border-left-color: #ec4899; }
        .order-card.saved { border-left-color: #10b981; background: rgba(16, 185, 129, 0.08); }
        .order-header {
            display: flex;
            justify-content: space-between;
            align-items: flex-start;
            flex-wrap: wrap;
            gap: 10px;
            padding-bottom: 12px;
            border-bottom: 1px solid rgba(255,255,255,0.08);
            margin-bottom: 12px;
        }
        .inv-title { font-size: 18px; font-weight: 800; color: #38bdf8; font-family: monospace; }
        .items-box {
            background: rgba(15, 23, 42, 0.65);
            border: 1px solid rgba(255,255,255,0.06);
            border-radius: 7px;
            padding: 10px 12px;
            margin-bottom: 14px;
            font-size: 13px;
            color: #cbd5e1;
        }
        .grid-2 {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
            gap: 12px;
            margin-bottom: 12px;
        }
        label {
            display: block;
            font-size: 12px;
            font-weight: 700;
            color: #94a3b8;
            margin-bottom: 5px;
            text-transform: uppercase;
        }
        select, input[type="date"], input[type="file"], textarea {
            width: 100%;
            background: #0f172a;
            border: 1px solid rgba(255,255,255,0.18);
            color: #f8fafc;
            padding: 10px 12px;
            border-radius: 7px;
            font-size: 14px;
        }
        select:focus, input:focus, textarea:focus {
            outline: none;
            border-color: #38bdf8;
        }
        .btn-submit {
            background: linear-gradient(135deg, #16a34a 0%, #15803d 100%);
            color: #ffffff;
            border: none;
            padding: 12px 22px;
            font-size: 14px;
            font-weight: 800;
            border-radius: 8px;
            cursor: pointer;
            width: 100%;
            transition: opacity 0.2s;
        }
        .btn-submit:disabled { opacity: 0.55; cursor: not-allowed; }
        .status-msg {
            margin-top: 10px;
            font-size: 13px;
            font-weight: 700;
            display: none;
            padding: 9px 12px;
            border-radius: 6px;
        }
        .voltage-pill {
            display: inline-block;
            background: rgba(245, 158, 11, 0.16);
            color: #fcd34d;
            border: 1px solid rgba(245, 158, 11, 0.4);
            padding: 3px 9px;
            border-radius: 5px;
            font-size: 12px;
            font-weight: 700;
            margin-top: 6px;
        }
    </style>
</head>
<body>
    <div class="topbar">
        <div class="topbar-inner">
            <div style="display: flex; align-items: center; gap: 14px;">
                <img src="/media/tecfag_logo_white.png" alt="Tecfag" style="height: 32px; width: auto;" onerror="this.style.display='none'">
                <div>
                    <div style="font-size: 11px; color: #fca5a5; font-weight: 800; letter-spacing: 0.8px; text-transform: uppercase;">
                        ${isPt ? 'PORTAL OFICIAL DE FORNECEDORES' : 'OFFICIAL SUPPLIER PRODUCTION PORTAL • 供应商生产进度中心'}
                    </div>
                    <div style="font-size: 17px; font-weight: 800; color: #ffffff;">${escapeHtml(sup.name)}</div>
                </div>
            </div>
            <div style="font-size: 12px; color: #94a3b8; text-align: right;">
                Tecfag Group (Brazil)<br>
                <strong style="color: #34d399;">● Secure Direct Link</strong>
            </div>
        </div>
    </div>

    <div class="container">
        ${isPreview ? `
        <div class="preview-banner">
            <strong>🧪 MODO DEMONSTRAÇÃO / TESTE (Gilson / Tecfag):</strong> Esta é a tela exata que <strong>${escapeHtml(sup.name)}</strong> verá no computador ou celular (WeChat) ao clicar no botão do e-mail. Neste link de teste (<code>?preview=1</code>), clicar em salvar apenas simula o envio sem alterar datas reais dos seus cards!
        </div>` : ''}

        <div style="margin-bottom: 18px; font-size: 14px; color: #cbd5e1;">
            ${isPt
                ? 'Atualize abaixo a previsão de prontidão de cada pedido ativo e informe se há qualquer pendência técnica por parte da Tecfag:'
                : 'Please review your active Tecfag order(s) below, confirm the <strong>Estimated Cargo Ready Date (预计完工日期)</strong>, and flag if anything is needed from our Engineering team:'}
        </div>

        <div id="orders-root"></div>
    </div>

    <script>
        const IS_PREVIEW = ${isPreview ? 'true' : 'false'};
        const IS_PT = ${isPt ? 'true' : 'false'};
        const PORTAL_TOKEN = ${JSON.stringify(token)};
        const ORDERS = ${ordersJsonSafe};

        function esc(s) {
            return String(s == null ? '' : s)
                .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        }

        function renderOrders() {
            const root = document.getElementById('orders-root');
            if (!ORDERS || ORDERS.length === 0) {
                root.innerHTML = '<div style="background:#1e293b; padding:28px; border-radius:10px; text-align:center; color:#94a3b8;">✅ All active manufacturing orders are currently shipped or up to date! Thank you! / 目前暂无待更新的在产订单，谢谢！</div>';
                return;
            }

            root.innerHTML = ORDERS.map((ord, idx) => {
                const isCol3 = ord.stage === 'PACKING_LIST_EMBARQUE';
                const itemsHtml = (ord.items || []).map(it =>
                    '<div style="margin-bottom:4px;">• <strong>' + esc(it.qty) + 'x</strong> ' +
                    (it.model ? '<strong style="color:#f8fafc;">' + esc(it.model) + '</strong> — ' : '') +
                    esc(it.description) + '</div>'
                ).join('');

                const voltHtml = (ord.voltage_specs && ord.voltage_specs.length > 0)
                    ? '<div class="voltage-pill">⚡ Brazil Spec: ' + esc(ord.voltage_specs.join(' / ')) + ' (60Hz)</div>'
                    : '';

                const curPct = isCol3 ? 100 : (Number(ord.progress_pct) || 25);
                const curBlocker = ord.blocker_code || 'NONE';

                return \`
                <form class="order-card \${isCol3 ? 'col3' : ''}" id="card-\${idx}" onsubmit="submitOrderUpdate(event, \${idx})">
                    <div class="order-header">
                        <div>
                            <div class="inv-title">Invoice / PI: \${esc(ord.invoice_number)}</div>
                            <div style="font-size:12px; color:#94a3b8;">Tecfag PO: \${esc((ord.po_numbers || []).join(', '))} \${ord.is_project ? '• Ref: ' + esc((ord.project_short_refs || []).join('/')) : '• Stock Order'}</div>
                            \${voltHtml}
                        </div>
                        <div>
                            <span style="background:\${isCol3 ? 'rgba(236,72,153,0.2)' : 'rgba(245,158,11,0.2)'}; color:\${isCol3 ? '#f472b6' : '#fbbf24'}; border:1px solid \${isCol3 ? '#ec4899' : '#f59e0b'}; padding:4px 10px; border-radius:6px; font-size:11.5px; font-weight:800;">
                                \${isCol3 ? '📦 READY / PENDING SHIPPING DOCS (待提供装箱单)' : '🏭 IN MANUFACTURING (生产中)'}
                            </span>
                        </div>
                    </div>

                    <div class="items-box">
                        \${itemsHtml || 'Equipment as per Proforma Invoice'}
                    </div>

                    <div class="grid-2">
                        <div>
                            <label>\${IS_PT ? '1. Etapa Atual de Produção' : '1. Production Stage / 当前生产进度 *'}</label>
                            <select id="pct-\${idx}" required>
                                <option value="0" \${curPct === 0 ? 'selected' : ''}>0% — Scheduled / Waiting Start (已排产/待开工)</option>
                                <option value="25" \${curPct === 25 ? 'selected' : ''}>25% — Parts & Machining (零件加工备料中)</option>
                                <option value="50" \${curPct === 50 ? 'selected' : ''}>50% — Mechanical Assembly (机械组装中)</option>
                                <option value="75" \${curPct === 75 ? 'selected' : ''}>75% — Electrical 60Hz & FAT Testing (电气调试及试机)</option>
                                <option value="100" \${curPct === 100 ? 'selected' : ''}>100% — Cargo Ready for Shipment (已完工待出货)</option>
                            </select>
                        </div>
                        <div>
                            <label>\${IS_PT ? '2. Data Prevista de Prontidão (CRD)' : '2. Estimated Cargo Ready Date / 预计完工日期 *'}</label>
                            <input type="date" id="crd-\${idx}" value="\${esc(ord.fabrication_end_date || '')}" required>
                        </div>
                    </div>

                    <div class="grid-2">
                        <div>
                            <label>\${IS_PT ? '3. Falta algo da Tecfag?' : '3. Anything Missing from Tecfag? / 是否缺少我方资料?'}</label>
                            <select id="blk-\${idx}">
                                <option value="NONE" \${curBlocker === 'NONE' ? 'selected' : ''}>✅ Nothing missing — On schedule (一切正常，按期生产)</option>
                                <option value="WAITING_VOLTAGE" \${curBlocker === 'WAITING_VOLTAGE' ? 'selected' : ''}>⚡ Waiting 220V/380V 60Hz or Plug Confirmation (待确认电压/插头)</option>
                                <option value="WAITING_SAMPLES" \${curBlocker === 'WAITING_SAMPLES' ? 'selected' : ''}>📦 Waiting Bottle / Film / Product Samples (待收到测试样品/包材)</option>
                                <option value="WAITING_DRAWING" \${curBlocker === 'WAITING_DRAWING' ? 'selected' : ''}>📐 Waiting Drawing / Layout Approval (待确认技术图纸)</option>
                                <option value="WAITING_SWIFT" \${curBlocker === 'WAITING_SWIFT' ? 'selected' : ''}>💳 Waiting Deposit / SWIFT Copy (待确认定金水单)</option>
                                <option value="COMPONENT_DELAY" \${curBlocker === 'COMPONENT_DELAY' ? 'selected' : ''}>⏳ Sub-component / Custom Part Delay (配件交期延迟 - 请在备注说明)</option>
                            </select>
                        </div>
                        <div>
                            <label>\${IS_PT ? '4. Fotos & Packing List (Máx. 8 MB por arquivo)' : '4. Upload Machine Photos or Packing List (选填: 机器照片/装箱单 • Max 8 MB)'}</label>
                            <input type="file" id="files-\${idx}" multiple accept="image/*,video/*,.pdf,.xls,.xlsx" onchange="validatePortalFiles(this, \${idx})">
                            <div style="font-size: 11.5px; color: #94a3b8; margin-top: 4px; line-height: 1.4;">
                                \${IS_PT
                                    ? '📸 Recomendado: Fotos nítidas da máquina/plaqueta e PDF/Excel (até 8 MB). Vídeos grandes: enviar via WhatsApp/WeChat.'
                                    : '📸 Recommended: Clear machine &amp; 60Hz nameplate photos or PDF/Excel (max <strong>8 MB</strong>/file). For larger FAT videos, please send via WeChat!<br>建议优先上传清晰的机器/铭牌照片或装箱单（单文件限 <strong>8MB</strong> 内；较大试机视频请发微信）。'}
                            </div>
                            <div id="file-warn-\${idx}" style="display: none; margin-top: 8px; background: rgba(245, 158, 11, 0.16); border: 1px solid #f59e0b; border-left: 4px solid #f59e0b; color: #fef3c7; padding: 10px 12px; border-radius: 7px; font-size: 12.5px; line-height: 1.5;"></div>
                        </div>
                    </div>

                    <div style="margin-bottom: 14px;">
                        <label>\${IS_PT ? '5. Observações / Pesos & Medidas CBM (Opcional)' : '5. Short Remarks / CBM & Gross Weight / 备注说明 (Optional)'}</label>
                        <textarea id="rem-\${idx}" rows="2" placeholder="\${IS_PT ? 'Ex: Máquina em teste elétrico, pronta dia 25...' : 'Optional notes, wooden case dimensions/CBM, video link, or details if anything is missing...'}">\${esc(ord.blocker_note || '')}</textarea>
                    </div>

                    <button type="submit" class="btn-submit" id="btn-\${idx}">
                        \${IS_PT ? '✅ Confirmar & Enviar Atualização' : '✅ Submit Status Update / 提交更新'}
                    </button>
                    <div class="status-msg" id="msg-\${idx}"></div>
                </form>
                \`;
            }).join('');
        }

        const MAX_FILE_BYTES = 8 * 1024 * 1024; // 8 MB

        function validatePortalFiles(input, idx) {
            const warnBox = document.getElementById('file-warn-' + idx);
            if (!warnBox || !input || !input.files) return;

            const oversized = [];
            const validFiles = [];

            for (let i = 0; i < input.files.length; i++) {
                const f = input.files[i];
                if (f.size > MAX_FILE_BYTES) {
                    oversized.push({
                        name: f.name,
                        mb: (f.size / (1024 * 1024)).toFixed(1),
                        isVideo: (f.type && f.type.indexOf('video/') === 0) || /\.(mp4|mov|avi|mkv|webm)$/i.test(f.name)
                    });
                } else {
                    validFiles.push(f);
                }
            }

            if (oversized.length === 0) {
                warnBox.style.display = 'none';
                warnBox.innerHTML = '';
                return;
            }

            // Manter os arquivos leves (ex: fotos) e remover apenas o arquivo/vídeo acima de 8 MB
            try {
                if (typeof DataTransfer !== 'undefined') {
                    const dt = new DataTransfer();
                    validFiles.forEach(vf => dt.items.add(vf));
                    input.files = dt.files;
                } else {
                    input.value = '';
                }
            } catch (err) {
                input.value = '';
            }

            const namesDesc = oversized.map(o => '"' + esc(o.name) + '" (' + o.mb + ' MB)').join(', ');
            const keptMsgEn = validFiles.length > 0
                ? '<div style="margin-top:5px; color:#6ee7b7; font-weight:700;">✅ Your ' + validFiles.length + ' valid photo(s)/document(s) under 8 MB were kept and are ready to send!</div>'
                : '';

            if (IS_PT) {
                warnBox.innerHTML =
                    '<strong>⚠️ Arquivo acima do limite permitido (Máximo: 8 MB por arquivo):</strong><br>' +
                    'O arquivo ' + namesDesc + ' excede 8 MB e foi removido.<br>' +
                    '📸 <strong>Recomendação:</strong> Envie <strong>apenas fotos nítidas</strong> da máquina e da plaqueta por aqui (é muito mais rápido!) e envie vídeos maiores pelo WhatsApp/WeChat (ou cole o link nas observações abaixo).' +
                    keptMsgEn;
            } else {
                warnBox.innerHTML =
                    '<strong>⚠️ File size limit is 8 MB per file / 单个文件大小上限为 8 MB：</strong><br>' +
                    'The file ' + namesDesc + ' exceeds the <strong>8 MB</strong> limit and could not be attached.<br>' +
                    '📸 <strong>Tip:</strong> Please upload <strong>clear photos only</strong> (machine &amp; 60Hz nameplate) right here — photos upload in seconds! If you have a large <strong>FAT test video</strong>, kindly send it directly to Gilson (WeChat: <code>gilsondonato</code>) or Fernando (WeChat: <code>wxid_lahb69yx86hv22</code>), or paste a cloud link below.<br>' +
                    '<span style="color:#fde68a;"><strong>中文提示：</strong> 您选择的文件超过 <strong>8 MB</strong> 限制，系统已自动移除超大视频。<strong>强烈建议在此仅上传清晰的机器及60Hz铭牌照片</strong>（几秒钟即可传完！）；如有较大的<strong>试机视频（FAT）</strong>，请直接通过<strong>微信（WeChat）</strong>发送给 Gilson 或 Fernando，或在下方备注粘贴网盘链接。</span>' +
                    keptMsgEn;
            }
            warnBox.style.display = 'block';
        }

        async function submitOrderUpdate(e, idx) {
            e.preventDefault();
            const ord = ORDERS[idx];
            const btn = document.getElementById('btn-' + idx);
            const msg = document.getElementById('msg-' + idx);
            const card = document.getElementById('card-' + idx);

            if (IS_PREVIEW) {
                msg.style.display = 'block';
                msg.style.background = 'rgba(37, 99, 235, 0.25)';
                msg.style.color = '#93c5fd';
                msg.innerText = '🧪 Simulação concluída com sucesso! (Modo Preview: nenhum dado real foi alterado no MRP).';
                return;
            }

            btn.disabled = true;
            btn.innerText = '⏳ Uploading & Saving... / 正在提交...';
            msg.style.display = 'none';

            try {
                const fd = new FormData();
                fd.append('order_ids', JSON.stringify(ord.order_ids || [ord.order_id]));
                fd.append('invoice_number', ord.invoice_number || '');
                fd.append('progress_pct', document.getElementById('pct-' + idx).value);
                fd.append('cargo_ready_date', document.getElementById('crd-' + idx).value);
                fd.append('blocker_code', document.getElementById('blk-' + idx).value);
                fd.append('remarks', document.getElementById('rem-' + idx).value);

                const fileInput = document.getElementById('files-' + idx);
                if (fileInput && fileInput.files) {
                    for (let i = 0; i < fileInput.files.length; i++) {
                        fd.append('files', fileInput.files[i]);
                    }
                }

                const res = await fetch('/api/public/supplier-portal/' + encodeURIComponent(PORTAL_TOKEN) + '/submit', {
                    method: 'POST',
                    body: fd
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Failed to submit update');

                card.classList.add('saved');
                msg.style.display = 'block';
                msg.style.background = 'rgba(16, 185, 129, 0.2)';
                msg.style.border = '1px solid #10b981';
                msg.style.color = '#6ee7b7';
                msg.innerText = '✅ Thank you! Status saved directly to Tecfag Engineering. / 提交成功！我方工程部已收到最新进度，非常感谢！';
                btn.innerText = '✅ Updated / 已更新 (Click to update again if needed)';
            } catch (err) {
                msg.style.display = 'block';
                msg.style.background = 'rgba(239, 68, 68, 0.2)';
                msg.style.color = '#fca5a5';
                msg.innerText = '❌ Error: ' + err.message;
                btn.innerText = '✅ Submit Status Update / 提交更新';
            } finally {
                btn.disabled = false;
            }
        }

        renderOrders();
    </script>
</body>
</html>`;

            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.send(html);
        } catch (err) {
            res.status(500).send('Internal Server Error loading Supplier Portal.');
        }
    });

    // Wrapper amigável para capturar erro de arquivo > 8 MB no backend com mensagem clara incentivando fotos
    function handlePortalUploadMiddleware(req, res, next) {
        const uploader = portalUpload.array('files', 5);
        uploader(req, res, (err) => {
            if (err) {
                if (err.code === 'LIMIT_FILE_SIZE') {
                    return res.status(413).json({
                        error: 'Maximum file size is 8 MB per file. Please upload clear machine photos here, and send larger FAT videos via WeChat! / 单个文件上限为 8MB，建议在此仅上传清晰照片，较大试机视频请通过微信发送！'
                    });
                }
                return res.status(400).json({ error: 'Upload error: ' + err.message });
            }
            next();
        });
    }

    // Submissão Pública do Fornecedor via Magic Link -> Alimenta o MRP Automaticamente!
    app.post('/api/public/supplier-portal/:token/submit', handlePortalUploadMiddleware, async (req, res) => {
        try {
            const token = String(req.params.token || '').trim();
            if (!token || token.length < 16) {
                return res.status(403).json({ error: 'Invalid portal token.' });
            }

            const supplier = await dbGet('SELECT * FROM stock_suppliers WHERE portal_token = ?', [token]);
            if (!supplier) {
                return res.status(403).json({ error: 'Supplier portal token not found.' });
            }

            let orderIds = safeJson(req.body.order_ids, []);
            if (!Array.isArray(orderIds) || orderIds.length === 0) {
                if (req.body.order_id) orderIds = [Number(req.body.order_id)];
            }
            orderIds = orderIds.map(id => parseInt(id, 10)).filter(Boolean);
            if (orderIds.length === 0) {
                return res.status(400).json({ error: 'No valid order specified.' });
            }

            const progressPct = Math.max(0, Math.min(100, parseInt(req.body.progress_pct, 10) || 0));
            const newReadyDate = String(req.body.cargo_ready_date || '').trim();
            const blockerCode = String(req.body.blocker_code || 'NONE').trim().toUpperCase();
            const remarks = String(req.body.remarks || '').trim().slice(0, 1500);
            const nowIso = new Date().toISOString();
            const uploadedFiles = Array.isArray(req.files) ? req.files : [];

            const blockerPtLabels = {
                'NONE': '',
                'WAITING_VOLTAGE': 'Fábrica aguardando confirmação de Tensão Elétrica (220V/380V 60Hz) ou padrão de plugue',
                'WAITING_SAMPLES': 'Fábrica aguardando chegada de Amostras / Frascos / Bobina de Filme para teste FAT',
                'WAITING_DRAWING': 'Fábrica aguardando aprovação de Desenho Técnico / Layout pela Engenharia Tecfag',
                'WAITING_SWIFT': 'Fábrica aguardando comprovante SWIFT / confirmação financeira do sinal',
                'COMPONENT_DELAY': 'Fábrica reportou atraso em subcomponente específico'
            };

            const sanitizedPtDraft = buildClientSafeDraftFromSupplierUpdate({
                progressPct,
                newReadyDate,
                blockerCode,
                remarks
            });

            const savedFilesMeta = uploadedFiles.map(f => ({
                originalName: f.originalname,
                filename: f.filename,
                relPath: `uploads/${f.filename}`,
                mimetype: f.mimetype,
                size: f.size
            }));

            let updatedCount = 0;

            for (const ordId of orderIds) {
                const ord = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [ordId]);
                if (!ord) continue;
                // Segurança: garantir que esta ordem realmente pertence a este fornecedor!
                const belongs = (Number(ord.supplier_id) === Number(supplier.id)) || doesSupplierMatchName(supplier, ord.supplier_name);
                if (!belongs) continue;

                const prevDate = ord.fabrication_end_date || null;
                let slippageDays = 0;
                if (prevDate && newReadyDate && /^\d{4}-\d{2}-\d{2}$/.test(prevDate) && /^\d{4}-\d{2}-\d{2}$/.test(newReadyDate)) {
                    const dPrev = new Date(`${prevDate}T12:00:00`);
                    const dNew = new Date(`${newReadyDate}T12:00:00`);
                    if (!isNaN(dPrev.getTime()) && !isNaN(dNew.getTime())) {
                        slippageDays = Math.round((dNew - dPrev) / (1000 * 60 * 60 * 24));
                    }
                }

                // Se enviou PDF/XLS na etapa de Packing List ou 100% pronto e ordem ainda não tinha packing_list_file_path
                const docFile = savedFilesMeta.find(f => /\.(pdf|xlsx?|csv)$/i.test(f.originalName));
                const nextPackingPath = (!ord.packing_list_file_path && docFile && (ord.stage === 'PACKING_LIST_EMBARQUE' || progressPct === 100))
                    ? docFile.relPath
                    : ord.packing_list_file_path;

                await dbRun(`
                    UPDATE stock_orders
                    SET fabrication_end_date = COALESCE(?, fabrication_end_date),
                        supplier_progress_pct = ?,
                        supplier_blocker_code = ?,
                        supplier_blocker_note = ?,
                        last_supplier_update_at = ?,
                        packing_list_file_path = COALESCE(?, packing_list_file_path),
                        updated_at = ?
                    WHERE id = ?
                `, [
                    newReadyDate || null,
                    progressPct,
                    blockerCode,
                    remarks || null,
                    nowIso,
                    nextPackingPath,
                    nowIso,
                    ord.id
                ]);

                // Descobrir projetos vinculados à ordem ou aos itens dela
                const ordItems = await dbAll('SELECT DISTINCT project_code FROM stock_order_items WHERE order_id = ? AND project_code IS NOT NULL', [ord.id]);
                const prjCodes = new Set();
                if (ord.project_code) prjCodes.add(String(ord.project_code).trim());
                ordItems.forEach(it => { if (it.project_code) prjCodes.add(String(it.project_code).trim()); });

                for (const pCode of prjCodes) {
                    const prj = await dbGet('SELECT * FROM projects WHERE code = ?', [pCode]);
                    if (!prj) continue;

                    // Atualizar data de término fabril no card do projeto
                    if (newReadyDate) {
                        await dbRun('UPDATE projects SET import_fabrication_end_date = ?, lastUpdate = ? WHERE code = ?', [newReadyDate, nowIso, pCode]);
                    }

                    // Ponte Automática Segura p/ Segunda-feira 07:30:
                    // Se NÃO houver bloqueio técnico e NÃO houver atraso relevante (> 5 dias), atualiza automaticamente client_weekly_note!
                    // Caso haja bloqueio ou reprogramação > 5 dias, retém a nota para revisão humana antes de ir ao comercial.
                    if (blockerCode === 'NONE' && slippageDays <= 5) {
                        await dbRun('UPDATE projects SET client_weekly_note = ?, lastUpdate = ? WHERE code = ?', [sanitizedPtDraft, nowIso, pCode]).catch(() => {});
                    }

                    // Se o fornecedor apontou bloqueio da Tecfag (amostra, tensão, desenho), acender alerta de pendência no projeto (sem apagar pendência anterior já aberta)!
                    if (blockerCode !== 'NONE' && blockerPtLabels[blockerCode]) {
                        const issueType = blockerCode === 'WAITING_SAMPLES' ? 'AMOSTRAS' : 'DEFINICAO';
                        const issueDesc = `${blockerPtLabels[blockerCode]}${remarks ? ' — Nota fábrica: ' + remarks : ''}`;
                        if (!prj.pending_issue || prj.pending_issue === 'NENHUMA') {
                            await dbRun(
                                'UPDATE projects SET pending_issue = ?, pending_issue_desc = ?, pending_issue_since = COALESCE(pending_issue_since, ?), lastUpdate = ? WHERE code = ?',
                                [issueType, issueDesc, nowIso, nowIso, pCode]
                            );
                        }
                    }

                    // Salvar arquivos enviados pelo fornecedor nos anexos do card do projeto
                    for (const fMeta of savedFilesMeta) {
                        await dbRun(
                            'INSERT INTO attachments (projectCode, phase, fileName, fileType, filePath, dateAdded) VALUES (?, ?, ?, ?, ?, ?)',
                            [pCode, progressPct === 100 ? 'packing_list' : 'supplier_portal', fMeta.originalName, fMeta.mimetype, fMeta.relPath, nowIso]
                        ).catch(() => {});
                    }

                    // Registrar comentário automático na timeline interna do projeto (visível para Engenharia/Compras)
                    const filesMsg = savedFilesMeta.length > 0 ? ` | 📎 Arquivos enviados: ${savedFilesMeta.map(f => f.originalName).join(', ')}` : '';
                    const blockerMsg = blockerCode !== 'NONE' ? `\n⚠️ BLOQUEIO APONTADO PELA FÁBRICA: ${blockerPtLabels[blockerCode]}` : '\n✅ Sem pendências/bloqueios apontados pela fábrica.';
                    const slipMsg = slippageDays > 0 ? ` (⚠️ Reprogramado +${slippageDays} dias vs. ${prevDate})` : (slippageDays < 0 ? ` (🟢 Antecipado ${Math.abs(slippageDays)} dias vs. ${prevDate})` : '');
                    const timelineMsg = `🏭 [PORTAL FORNECEDOR • ${supplier.name}] Atualizou Invoice ${ord.invoice_number || ord.po_number}: Avanço ${progressPct}% | Previsão Prontidão (CRD): ${newReadyDate || '-'}${slipMsg}.${blockerMsg}${remarks ? '\n💬 Obs. Fábrica: ' + remarks : ''}${filesMsg}\n💡 Sugestão higienizada p/ Comercial: "${sanitizedPtDraft}"`;

                    await dbRun(
                        'INSERT INTO comments (projectCode, user, message, dateAdded, attachmentPath, attachmentName) VALUES (?, ?, ?, ?, ?, ?)',
                        [
                            pCode,
                            `Portal Fornecedor (${supplier.contact_person || supplier.name})`,
                            timelineMsg,
                            nowIso,
                            savedFilesMeta[0] ? savedFilesMeta[0].relPath : null,
                            savedFilesMeta[0] ? savedFilesMeta[0].originalName : null
                        ]
                    ).catch(() => {});
                }

                await dbRun(`
                    INSERT INTO supplier_portal_submissions
                    (supplier_id, supplier_name, order_id, po_number, invoice_number, project_code, prev_ready_date, new_ready_date,
                     slippage_days, progress_pct, blocker_code, supplier_remarks, ai_sanitized_pt_note, files_json, submitted_ip, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `, [
                    supplier.id,
                    supplier.name,
                    ord.id,
                    ord.po_number,
                    ord.invoice_number,
                    ord.project_code || null,
                    prevDate,
                    newReadyDate || null,
                    slippageDays,
                    progressPct,
                    blockerCode,
                    remarks || null,
                    sanitizedPtDraft,
                    JSON.stringify(savedFilesMeta),
                    String(req.ip || ''),
                    nowIso
                ]);

                updatedCount++;
            }

            await dbRun('UPDATE stock_suppliers SET last_portal_response_at = ? WHERE id = ?', [nowIso, supplier.id]);

            res.json({
                success: true,
                updated_orders: updatedCount,
                ai_sanitized_pt_note: sanitizedPtDraft
            });
        } catch (err) {
            console.error('[SUPPLIER PORTAL SUBMIT ERROR]:', err);
            res.status(500).json({ error: 'Error saving supplier update: ' + err.message });
        }
    });

    // 9. Aplicar com 1 clique a sugestão higienizada em Português na Nota Semanal Comercial (client_weekly_note) do projeto
    app.post('/api/supplier-updates/submissions/:id/apply-client-note', authenticateToken, requireSupplierManagePermission, async (req, res) => {
        try {
            const subId = parseInt(req.params.id, 10);
            const sub = await dbGet('SELECT * FROM supplier_portal_submissions WHERE id = ?', [subId]);
            if (!sub || !sub.project_code) {
                return res.status(400).json({ error: 'Esta atualização refere-se a pedido de Estoque (não vinculada a um projeto específico de cliente).' });
            }
            const customNote = (req.body && req.body.note) ? String(req.body.note).trim() : sub.ai_sanitized_pt_note;
            await dbRun('ALTER TABLE projects ADD COLUMN client_weekly_note TEXT').catch(() => {});
            await dbRun('UPDATE projects SET client_weekly_note = ?, lastUpdate = ? WHERE code = ?', [customNote, new Date().toISOString(), sub.project_code]);
            res.json({ success: true, project_code: sub.project_code, client_weekly_note: customNote });
        } catch (err) {
            res.status(500).json({ error: 'Erro ao aplicar nota comercial: ' + err.message });
        }
    });
};
