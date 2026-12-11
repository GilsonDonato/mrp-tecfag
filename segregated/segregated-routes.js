const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const xlsx = require('xlsx');

module.exports = function registerSegregatedModule({
    app,
    mrpDb,
    authenticateToken,
    DB_DIR,
    skuNcmMap
}) {
    const SEG_DB_PATH = path.join(DB_DIR, 'tecfag_segregados.db');
    const SEG_BACKUPS_DIR = path.join(DB_DIR, 'backups_segregados');
    const PARTS_DB_PATH = path.join(DB_DIR, 'tecfag_pecas.db');
    const SKUS_CSV_PATH = path.join(__dirname, '..', 'skus.csv');
    const PRODUCTS_JSON_PATH = path.join(__dirname, '..', 'data', 'products.json');
    const SEED_0013_CSV_PATH = path.join(__dirname, 'seed_local_0013.csv');

    const segDb = new sqlite3.Database(SEG_DB_PATH, (err) => {
        if (err) {
            console.error('[SEGREGADOS DB] Erro ao abrir banco tecfag_segregados.db:', err.message);
        } else {
            try { segDb.configure('busyTimeout', 8000); } catch (e) {}
            console.log(`[SEGREGADOS DB] Conectado com sucesso ao banco isolado de segregados: ${SEG_DB_PATH}`);
            initSegregatedDatabase();
        }
    });

    // Trava em memória por máquina contra duplo-clique / requisições concorrentes
    const activeMachineLocks = new Set();
    async function withMachineLock(machineId, fn) {
        const key = String(machineId);
        if (activeMachineLocks.has(key)) {
            const err = new Error('Já existe uma operação em andamento para esta máquina. Aguarde um instante.');
            err.status = 409;
            throw err;
        }
        activeMachineLocks.add(key);
        try {
            return await fn();
        } finally {
            activeMachineLocks.delete(key);
        }
    }

    const uploadMemory = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 25 * 1024 * 1024 }
    });

    // Helpers Promise para SQLite (Segregados)
    const sRun = (sql, params = []) => new Promise((resolve, reject) => {
        segDb.run(sql, params, function (err) {
            err ? reject(err) : resolve(this);
        });
    });
    const sGet = (sql, params = []) => new Promise((resolve, reject) => {
        segDb.get(sql, params, (err, row) => {
            err ? reject(err) : resolve(row);
        });
    });
    const sAll = (sql, params = []) => new Promise((resolve, reject) => {
        segDb.all(sql, params, (err, rows) => {
            err ? reject(err) : resolve(rows || []);
        });
    });

    // Helpers Promise para SQLite do Módulo de Peças (integração nativa c/ tecfag_pecas.db)
    function withPartsDb(fn) {
        return new Promise((resolve, reject) => {
            if (!fs.existsSync(PARTS_DB_PATH)) {
                return resolve(null);
            }
            const pdb = new sqlite3.Database(PARTS_DB_PATH, (openErr) => {
                if (openErr) return resolve(null);
                try { pdb.configure('busyTimeout', 8000); } catch (e) {}
                pdb.run('PRAGMA journal_mode = WAL', () => {});
                const pGet = (sql, params = []) => new Promise((res, rej) => {
                    pdb.get(sql, params, (e, r) => (e ? rej(e) : res(r)));
                });
                const pAll = (sql, params = []) => new Promise((res, rej) => {
                    pdb.all(sql, params, (e, r) => (e ? rej(e) : res(r || [])));
                });
                const pRun = (sql, params = []) => new Promise((res, rej) => {
                    pdb.run(sql, params, function (e) { e ? rej(e) : res(this); });
                });
                Promise.resolve(fn({ pGet, pAll, pRun }))
                    .then((result) => {
                        pdb.close(() => resolve(result));
                    })
                    .catch((err) => {
                        pdb.close(() => reject(err));
                    });
            });
        });
    }

    const USER_DISPLAY_NAMES = {
        'admin': 'Administrador',
        'gilson': 'Gilson (Diretoria)',
        'gilson@tecfag.com.br': 'Gilson (Diretoria)',
        'vendas6': 'Patrícia (Gestão Segregados & Frota)',
        'vendas6@tecfag.com.br': 'Patrícia (Gestão Segregados & Frota)',
        'patricia': 'Patrícia (Gestão Segregados & Frota)',
        'patrícia': 'Patrícia (Gestão Segregados & Frota)',
        'marcio': 'Márcio Floriano (Líder de Estoque)',
        'márcio': 'Márcio Floriano (Líder de Estoque)',
        'marcio.floriano': 'Márcio Floriano (Líder de Estoque)',
        'almoxarifado2': 'Márcio Floriano (Líder de Estoque)',
        'almoxarifado2@tecfag.com.br': 'Márcio Floriano (Líder de Estoque)',
        'jhenifer': 'Jhenifer (Compras / ERP)',
        'adm@tecfag.com.br': 'Jhenifer (Compras / ERP)',
        'willian': 'Willian Santos (Operacional)',
        'operacional@valempack.com.br': 'Willian Santos (Operacional)',
        'operaciona@valempack.com.br': 'Willian Santos (Operacional)',
        'fernando': 'Fernando (Engenharia)',
        'fernando@tecfag.com.br': 'Fernando (Engenharia)',
        'engenharia': 'Equipe Engenharia',
        'heilio': 'Heilio (Assistência Técnica)',
        'assistencia6@tecfag.com.br': 'Heilio (Assistência Técnica)',
        'suporte2': 'Tarcísio (Suporte Técnico)',
        'suporte2@tecfag.com.br': 'Tarcísio (Suporte Técnico)',
        'vendas18': 'Guilherme Bertola (Peças / Pós-Venda)',
        'vendas18@tecfag.com.br': 'Guilherme Bertola (Peças / Pós-Venda)',
        'guilherme': 'Guilherme Bertola (Peças / Pós-Venda)',
        'assistencia@tecfag.com.br': 'Raiane Aguiar (Assistência / Peças)',
        'raiane': 'Raiane Aguiar (Assistência / Peças)',
        'assistencia4@tecfag.com.br': 'Maria Vitória (Assistência / Peças)',
        'mariavitoria': 'Maria Vitória (Assistência / Peças)',
        'vendas21@tecfag.com.br': 'Keicy Cardoso (Vendas / Peças)',
        'keicy': 'Keicy Cardoso (Vendas / Peças)',
        'assistencia7@tecfag.com.br': 'Matheus Henrique (Assistência / Peças)',
        'matheus': 'Matheus Henrique (Assistência / Peças)',
        'compras': 'Setor de Compras / Comex',
        'estoque': 'Almoxarifado / Estoque',
        'tecnico': 'Equipe Técnica / Oficina',
        'vendas': 'Diana (Vendas)',
        'vendas1': 'Alex (Vendas)',
        'vendas2': 'Jhordan (Vendas)',
        'vendas3': 'Nardeli (Vendas)',
        'vendas4': 'Lucas (Vendas)',
        'joao.lanza': 'João Lanza (Diretor)',
        'gerente': 'Gerente de Projetos',
        'gerente_comercial': 'Gerente Comercial'
    };

    function getFriendlyUserName(username) {
        if (!username) return 'Usuário';
        const clean = String(username).toLowerCase().trim();
        return USER_DISPLAY_NAMES[clean] || username;
    }

    function isMasterAdminUser(user) {
        if (!user) return false;
        const u = String(user.username || '').toLowerCase().trim();
        return (
            u === 'gilson' ||
            u === 'gilson@tecfag.com.br' ||
            u === 'admin'
        );
    }

    function isPatriciaUser(user) {
        if (!user) return false;
        const u = String(user.username || '').toLowerCase().trim();
        return u === 'vendas6' || u === 'vendas6@tecfag.com.br' || u === 'patricia' || u === 'patrícia';
    }

    function isMarcioUser(user) {
        if (!user) return false;
        const u = String(user.username || '').toLowerCase().trim();
        return (
            u === 'marcio' ||
            u === 'márcio' ||
            u === 'marcio.floriano' ||
            u === 'almoxarifado2' ||
            u === 'almoxarifado2@tecfag.com.br'
        );
    }

    async function getExtraAuthorizers() {
        try {
            const row = await sGet(`SELECT meta_val FROM segregated_meta WHERE meta_key = 'extra_authorizers_json'`);
            if (row && row.meta_val) {
                const arr = JSON.parse(row.meta_val);
                if (Array.isArray(arr)) return arr.map(x => String(x).toLowerCase().trim()).filter(Boolean);
            }
        } catch (e) {}
        return [];
    }

    async function canAuthorizeSegregation(user) {
        if (!user) return false;
        if (isPatriciaUser(user) || isMarcioUser(user) || isMasterAdminUser(user)) return true;
        const extras = await getExtraAuthorizers();
        const u = String(user.username || '').toLowerCase().trim();
        return extras.includes(u);
    }

    // Índice em memória de SKUs do ERP (skus.csv + products.json)
    const erpSkusIndex = {};
    function loadErpSkusIndex() {
        try {
            if (fs.existsSync(SKUS_CSV_PATH)) {
                const wb = xlsx.readFile(SKUS_CSV_PATH);
                const sheet = wb.Sheets[wb.SheetNames[0]];
                const rows = xlsx.utils.sheet_to_json(sheet, { header: 1 });
                for (let i = 1; i < rows.length; i++) {
                    const r = rows[i];
                    if (!r) continue;
                    const sku = String(r[2] || '').trim();
                    if (!sku) continue;
                    erpSkusIndex[sku.toUpperCase()] = {
                        sku,
                        name: String(r[3] || '').trim(),
                        vendorCode: String(r[4] || '').trim(),
                        manufacturer: String(r[5] || '').trim(),
                        ncm: String(r[6] || '').trim(),
                        unit: String(r[8] || 'UN').trim()
                    };
                }
            }
            if (fs.existsSync(PRODUCTS_JSON_PATH)) {
                const prods = JSON.parse(fs.readFileSync(PRODUCTS_JSON_PATH, 'utf8'));
                if (Array.isArray(prods)) {
                    prods.forEach((p) => {
                        const sku = String(p.sku || '').trim();
                        if (!sku) return;
                        const key = sku.toUpperCase();
                        const existing = erpSkusIndex[key] || {};
                        erpSkusIndex[key] = {
                            sku,
                            name: existing.name || String(p.name || '').trim(),
                            vendorCode: existing.vendorCode || '',
                            manufacturer: existing.manufacturer || '',
                            ncm: existing.ncm || (skuNcmMap && skuNcmMap[sku]) || '',
                            unit: existing.unit || 'UN'
                        };
                    });
                }
            }
            if (fs.existsSync(SEED_0013_CSV_PATH)) {
                const csvText = fs.readFileSync(SEED_0013_CSV_PATH, 'utf8');
                const seedItems = parseErp0013SheetBuffer(csvText, true);
                seedItems.forEach((it) => {
                    const sku = String(it.erp_sku || '').trim();
                    if (!sku) return;
                    const key = sku.toUpperCase();
                    const existing = erpSkusIndex[key] || {};
                    erpSkusIndex[key] = {
                        sku: existing.sku || sku,
                        name: existing.name || String(it.machine_name || '').trim(),
                        vendorCode: existing.vendorCode || String(it.vendor_model || '').trim(),
                        manufacturer: existing.manufacturer || String(it.manufacturer || '').trim(),
                        ncm: existing.ncm || (skuNcmMap && skuNcmMap[sku]) || '',
                        unit: existing.unit || String(it.unit || 'UN').trim(),
                        unitCost: it.unit_cost_brl || existing.unitCost || 0,
                        shelfAddress: it.shelf_address || existing.shelfAddress || ''
                    };
                });
            }
        } catch (e) {
            console.warn('[SEGREGADOS SKU INDEX] Aviso ao indexar skus:', e.message);
        }
    }
    loadErpSkusIndex();

    // Backup diário compactado
    function runSegregatedBackup() {
        try {
            if (!fs.existsSync(SEG_BACKUPS_DIR)) {
                fs.mkdirSync(SEG_BACKUPS_DIR, { recursive: true });
            }
            if (fs.existsSync(SEG_DB_PATH)) {
                const dateStr = new Date().toISOString().split('T')[0];
                const gzPath = path.join(SEG_BACKUPS_DIR, `tecfag_segregados_backup_${dateStr}.db.gz`);
                const buf = fs.readFileSync(SEG_DB_PATH);
                fs.writeFileSync(gzPath, zlib.gzipSync(buf));
            }
            const files = fs.readdirSync(SEG_BACKUPS_DIR)
                .filter(f => f.startsWith('tecfag_segregados_backup_'))
                .map(f => ({ full: path.join(SEG_BACKUPS_DIR, f), mtime: fs.statSync(path.join(SEG_BACKUPS_DIR, f)).mtime }))
                .sort((a, b) => a.mtime - b.mtime);
            if (files.length > 2) {
                files.slice(0, files.length - 2).forEach(f => {
                    try { fs.unlinkSync(f.full); } catch (e) {}
                });
            }
        } catch (e) {
            console.warn('[SEGREGADOS BACKUP] Aviso:', e.message);
        }
    }

    function parseLocalizedNumber(val) {
        if (val === null || val === undefined || val === '') return 0;
        if (typeof val === 'number') return isNaN(val) ? 0 : val;
        let s = String(val).trim();
        if (!s) return 0;
        if (s.includes(',') && s.includes('.')) {
            if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
                s = s.replace(/\./g, '').replace(',', '.');
            } else {
                s = s.replace(/,/g, '');
            }
        } else if (s.includes(',')) {
            s = s.replace(',', '.');
        }
        const n = parseFloat(s);
        return isNaN(n) ? 0 : n;
    }

    function parseErp0013SheetBuffer(bufferOrString, isString = false) {
        const wb = isString
            ? xlsx.read(bufferOrString, { type: 'string', raw: true })
            : xlsx.read(bufferOrString, { type: 'buffer', raw: true });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        const rows = xlsx.utils.sheet_to_json(sheet, { header: 1 });
        if (!rows || rows.length < 2) return [];

        const header = (rows[0] || []).map(h => String(h || '').toLowerCase().trim());
        const findCol = (patterns, fallbackIdx) => {
            const idx = header.findIndex(h => patterns.some(p => h.includes(p)));
            return idx >= 0 ? idx : fallbackIdx;
        };

        const idxSku = findCol(['item', 'sku', 'codigo', 'código'], 0);
        const idxDesc = findCol(['descri'], 1);
        const idxQty = findCol(['qtde', 'qtd', 'saldo'], 2);
        const idxUnitCost = findCol(['custo unit'], 3);
        const idxLocal = findCol(['local', 'armaz'], 4);
        const idxTotalVal = findCol(['valor total'], 5);
        const idxType = findCol(['tipo'], 6);
        const idxUm = findCol(['um', 'unid'], 7);
        const idxAddr = findCol(['endere'], 8);
        const idxVendor = findCol(['cod.antigo', 'cód.antigo', 'antigo', 'modelo fab'], 10);
        const idxManuf = findCol(['fabricante', 'fornecedor'], 12);

        const parsed = [];
        for (let i = 1; i < rows.length; i++) {
            const r = rows[i];
            if (!r) continue;
            const sku = String(r[idxSku] || '').trim().toUpperCase();
            const desc = String(r[idxDesc] || '').trim();
            if (!sku || !desc || sku === 'TOTAL' || sku === 'ITEM') continue;

            const qty = parseLocalizedNumber(r[idxQty]);
            if (qty <= 0) continue;

            const unitCost = parseLocalizedNumber(r[idxUnitCost]);
            const rawTotal = parseLocalizedNumber(r[idxTotalVal]);
            const totalCost = rawTotal > 0 ? +rawTotal.toFixed(2) : +(qty * unitCost).toFixed(2);
            const local = String(r[idxLocal] || '0013').trim() || '0013';
            const itemType = String(r[idxType] || 'PA').trim() || 'PA';
            const um = String(r[idxUm] || 'UN').trim() || 'UN';
            const addr = String(r[idxAddr] || '').trim();
            let vendorCode = String(r[idxVendor] || '').trim();
            let manufacturer = String(r[idxManuf] || '').trim();

            const erpRef = erpSkusIndex[sku];
            if (erpRef) {
                if (!vendorCode || vendorCode.toUpperCase() === sku) {
                    vendorCode = erpRef.vendorCode || vendorCode;
                }
                if (!manufacturer) {
                    manufacturer = erpRef.manufacturer || '';
                }
            }

            parsed.push({
                erp_sku: sku,
                machine_name: desc,
                qty,
                unit_cost_brl: unitCost,
                total_cost_brl: totalCost,
                erp_warehouse: local.padStart(4, '0'),
                item_type: itemType,
                unit: um,
                shelf_address: addr,
                vendor_model: vendorCode,
                manufacturer
            });
        }
        return parsed;
    }

    async function generateNextSegCode() {
        const row = await sGet('SELECT id FROM segregated_machines ORDER BY id DESC LIMIT 1');
        const nextNum = (row ? row.id : 0) + 1;
        return `SEG-${String(nextNum).padStart(4, '0')}`;
    }

    async function addSegTimeline(machineId, user, eventType, message) {
        const uname = user && user.username ? user.username : (typeof user === 'string' ? user : 'sistema');
        await sRun(
            `INSERT INTO segregated_timeline (machine_id, username, user_display, event_type, message, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [machineId, uname, getFriendlyUserName(uname), eventType, message, new Date().toISOString()]
        );
    }

    // Cache em memória rápido p/ Matriz de SKUs do MRP principal (indexa SKU ERP + Cód. Fábrica + Prefixo de Modelo)
    let cachedSkuSegregatedMap = {};
    async function refreshCachedSkuSegregatedMap() {
        try {
            const rows = await sAll(
                `SELECT erp_sku, vendor_model, machine_name, qty_segregated
                 FROM segregated_machines
                 WHERE stage NOT IN ('4_RECOMPOSTA_ESTOQUE', '5_RECUSADA_CANCELADA')
                   AND qty_segregated > 0`
            );
            const nextMap = {};
            const addKey = (rawKey, qty) => {
                const k = String(rawKey || '').toUpperCase().trim();
                if (!k || k.length < 3 || k === 'TESTE' || k === 'NULL' || k === 'S/N') return;
                if (!nextMap[k]) nextMap[k] = { qty: 0, cards: 0 };
                nextMap[k].qty = +(nextMap[k].qty + qty).toFixed(2);
                nextMap[k].cards += 1;
            };
            rows.forEach((r) => {
                const q = parseFloat(r.qty_segregated) || 0;
                if (q <= 0) return;
                const erpKey = String(r.erp_sku || '').toUpperCase().trim();
                addKey(erpKey, q);

                const vendorKey = String(r.vendor_model || '').toUpperCase().trim();
                if (vendorKey && vendorKey !== erpKey && !vendorKey.includes(' ')) {
                    addKey(vendorKey, q);
                }

                // Extrair código do modelo comercial no início da descrição (ex: "FL2000A - ...", "FQL450A-SELADORA...", "BSF-5545LE SELADORA...")
                const desc = String(r.machine_name || '').trim();
                const modelMatch = desc.match(/^([A-Z]{1,6}\-?\d{2,5}[A-Z0-9\/]{0,6})(?:\s|\-|$)/i);
                if (modelMatch) {
                    const modelToken = modelMatch[1].toUpperCase().trim();
                    if (modelToken !== erpKey && modelToken !== vendorKey) {
                        addKey(modelToken, q);
                    }
                }
            });
            cachedSkuSegregatedMap = nextMap;
        } catch (e) {}
        return cachedSkuSegregatedMap;
    }

    if (app && app.locals) {
        app.locals.getSegregatedSkuMap = () => cachedSkuSegregatedMap;
    }

    async function seedInitialLocal0013IfNeeded() {
        try {
            const already = await sGet(`SELECT meta_val FROM segregated_meta WHERE meta_key = 'seed_erp_0013_v1'`);
            if (already && already.meta_val === '1') {
                await refreshCachedSkuSegregatedMap();
                return;
            }
            if (!fs.existsSync(SEED_0013_CSV_PATH)) return;

            const csvText = fs.readFileSync(SEED_0013_CSV_PATH, 'utf8');
            const items = parseErp0013SheetBuffer(csvText, true);
            if (!items.length) return;

            // Ordenar do maior Valor Total para o menor na carga inicial p/ códigos SEG-0001.. refletirem a curva ABC
            items.sort((a, b) => (b.total_cost_brl - a.total_cost_brl) || a.erp_sku.localeCompare(b.erp_sku));

            const now = new Date().toISOString();
            let seq = 1;
            for (const it of items) {
                const segCode = `SEG-${String(seq++).padStart(4, '0')}`;
                const priority = it.total_cost_brl >= 15000 ? 'ALTA' : 'NORMAL';
                const ins = await sRun(
                    `INSERT INTO segregated_machines (
                        seg_code, stage, origin_source,
                        erp_sku, machine_name, vendor_model, manufacturer, serial_number,
                        qty_initial, qty_segregated, qty_recovered,
                        unit_cost_brl, total_cost_brl, recovered_value_brl,
                        erp_warehouse, item_type, unit, shelf_address,
                        withdrawal_reason, beneficiary_client,
                        requested_by, requested_by_display, requested_at,
                        auth_status, authorized_by, authorized_by_display, authorized_at,
                        priority, notes, stage_entry_at, created_at, updated_at
                    ) VALUES (?, '1_DIAGNOSTICO_PECAS', 'PASSIVO_ERP_0013', ?, ?, ?, ?, '', ?, ?, 0, ?, ?, 0, ?, ?, ?, ?, 'Passivo Inicial ERP (Local 0013)', '', 'sistema', 'Carga Oficial ERP (Local 0013)', ?, 'AUTORIZADO', 'patricia', 'Estoque Local 0013 (ERP)', ?, ?, '', ?, ?, ?)`,
                    [
                        segCode,
                        it.erp_sku,
                        it.machine_name,
                        it.vendor_model,
                        it.manufacturer,
                        it.qty,
                        it.qty,
                        it.unit_cost_brl,
                        it.total_cost_brl,
                        it.erp_warehouse,
                        it.item_type,
                        it.unit,
                        it.shelf_address,
                        now,
                        now,
                        priority,
                        now,
                        now,
                        now
                    ]
                );
                await sRun(
                    `INSERT INTO segregated_timeline (machine_id, username, user_display, event_type, message, created_at)
                     VALUES (?, 'sistema', 'Carga Oficial ERP (Local 0013)', 'IMPORT', ?, ?)`,
                    [
                        ins.lastID,
                        `Importado do relatório oficial do ERP (Local ${it.erp_warehouse}${it.shelf_address ? ' • Endereço ' + it.shelf_address : ''}) — Qtde: ${it.qty} ${it.unit} | Valor Total: R$ ${it.total_cost_brl.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}. Aguardando mapeamento das peças faltantes.`,
                        now
                    ]
                );
            }

            await sRun(
                `INSERT OR REPLACE INTO segregated_meta (meta_key, meta_val, updated_at) VALUES ('seed_erp_0013_v1', '1', ?)`,
                [now]
            );
            console.log(`[SEGREGADOS SEED] ✅ Carregados ${items.length} itens do Local 0013 com sucesso!`);
            await refreshCachedSkuSegregatedMap();
        } catch (err) {
            console.error('[SEGREGADOS SEED ERROR]:', err.message);
        }
    }

    function initSegregatedDatabase() {
        segDb.serialize(() => {
            segDb.run('PRAGMA journal_mode = WAL');
            segDb.run('PRAGMA foreign_keys = ON');

            segDb.run(`CREATE TABLE IF NOT EXISTS segregated_machines (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                seg_code TEXT UNIQUE NOT NULL,
                stage TEXT NOT NULL DEFAULT '1_DIAGNOSTICO_PECAS',
                origin_source TEXT DEFAULT 'PASSIVO_ERP_0013',
                erp_sku TEXT NOT NULL,
                machine_name TEXT NOT NULL,
                vendor_model TEXT,
                manufacturer TEXT,
                serial_number TEXT,
                qty_initial REAL NOT NULL DEFAULT 1,
                qty_segregated REAL NOT NULL DEFAULT 1,
                qty_recovered REAL NOT NULL DEFAULT 0,
                unit_cost_brl REAL NOT NULL DEFAULT 0,
                total_cost_brl REAL NOT NULL DEFAULT 0,
                recovered_value_brl REAL NOT NULL DEFAULT 0,
                erp_warehouse TEXT DEFAULT '0013',
                item_type TEXT DEFAULT 'PA',
                unit TEXT DEFAULT 'UN',
                shelf_address TEXT,
                withdrawal_reason TEXT,
                beneficiary_client TEXT,
                requested_by TEXT,
                requested_by_display TEXT,
                requested_at TEXT,
                auth_status TEXT DEFAULT 'AUTORIZADO',
                authorized_by TEXT,
                authorized_by_display TEXT,
                authorized_at TEXT,
                rejection_reason TEXT,
                workshop_ready_by TEXT,
                workshop_ready_at TEXT,
                workshop_notes TEXT,
                release_authorized_by TEXT,
                release_authorized_at TEXT,
                release_destination TEXT,
                release_condition_notes TEXT,
                qty_recovered_new REAL NOT NULL DEFAULT 0,
                qty_recovered_showroom REAL NOT NULL DEFAULT 0,
                recovered_new_brl REAL NOT NULL DEFAULT 0,
                recovered_showroom_brl REAL NOT NULL DEFAULT 0,
                linked_parts_req_id INTEGER,
                linked_parts_req_code TEXT,
                linked_po_or_container TEXT,
                eta_date TEXT,
                priority TEXT DEFAULT 'NORMAL',
                notes TEXT,
                stage_entry_at TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )`);
            segDb.run(`CREATE INDEX IF NOT EXISTS idx_seg_stage ON segregated_machines(stage)`);
            segDb.run(`CREATE INDEX IF NOT EXISTS idx_seg_sku ON segregated_machines(erp_sku)`);

            // Migrações idempotentes para bancos já existentes (Avaliação Patrícia: Máquina Nova vs Show Room Local 0014)
            segDb.run(`ALTER TABLE segregated_machines ADD COLUMN release_destination TEXT`, () => {});
            segDb.run(`ALTER TABLE segregated_machines ADD COLUMN release_condition_notes TEXT`, () => {});
            segDb.run(`ALTER TABLE segregated_machines ADD COLUMN qty_recovered_new REAL NOT NULL DEFAULT 0`, () => {});
            segDb.run(`ALTER TABLE segregated_machines ADD COLUMN qty_recovered_showroom REAL NOT NULL DEFAULT 0`, () => {});
            segDb.run(`ALTER TABLE segregated_machines ADD COLUMN recovered_new_brl REAL NOT NULL DEFAULT 0`, () => {});
            segDb.run(`ALTER TABLE segregated_machines ADD COLUMN recovered_showroom_brl REAL NOT NULL DEFAULT 0`, () => {});
            segDb.run(`ALTER TABLE segregated_machines ADD COLUMN auto_order_on_approve INTEGER NOT NULL DEFAULT 1`, () => {});

            segDb.run(`CREATE TABLE IF NOT EXISTS segregated_releases (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                machine_id INTEGER NOT NULL,
                seg_code TEXT NOT NULL,
                erp_sku TEXT NOT NULL,
                machine_name TEXT NOT NULL,
                qty_released REAL NOT NULL,
                unit_cost_brl REAL NOT NULL DEFAULT 0,
                total_value_brl REAL NOT NULL DEFAULT 0,
                destination TEXT NOT NULL,
                target_erp_warehouse TEXT NOT NULL,
                condition_notes TEXT,
                erp_transfer_note TEXT,
                authorized_by TEXT NOT NULL,
                authorized_at TEXT NOT NULL,
                FOREIGN KEY(machine_id) REFERENCES segregated_machines(id) ON DELETE CASCADE
            )`);
            segDb.run(`CREATE INDEX IF NOT EXISTS idx_seg_rel_mach ON segregated_releases(machine_id)`);

            segDb.run(`CREATE TABLE IF NOT EXISTS segregated_missing_parts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                machine_id INTEGER NOT NULL,
                unit_tag TEXT,
                part_erp_sku TEXT,
                part_name_pt TEXT NOT NULL,
                part_vendor_code TEXT,
                category TEXT DEFAULT 'MECANICA',
                qty REAL NOT NULL DEFAULT 1,
                unit TEXT DEFAULT 'UN',
                sourcing_route TEXT DEFAULT 'DEFINIR',
                part_status TEXT DEFAULT 'FALTA_COMPRAR',
                dest_client_or_os TEXT,
                withdrawn_by TEXT,
                withdrawn_at TEXT,
                authorized_by TEXT,
                authorized_at TEXT,
                linked_parts_req_id INTEGER,
                linked_parts_req_code TEXT,
                po_or_supplier_ref TEXT,
                eta_date TEXT,
                installed_by TEXT,
                installed_at TEXT,
                notes TEXT,
                FOREIGN KEY(machine_id) REFERENCES segregated_machines(id) ON DELETE CASCADE
            )`);
            segDb.run(`CREATE INDEX IF NOT EXISTS idx_seg_parts_mach ON segregated_missing_parts(machine_id)`);

            segDb.run(`CREATE TABLE IF NOT EXISTS segregated_timeline (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                machine_id INTEGER NOT NULL,
                username TEXT NOT NULL,
                user_display TEXT NOT NULL,
                event_type TEXT NOT NULL DEFAULT 'LOG',
                message TEXT NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY(machine_id) REFERENCES segregated_machines(id) ON DELETE CASCADE
            )`);
            segDb.run(`CREATE INDEX IF NOT EXISTS idx_seg_tl_mach ON segregated_timeline(machine_id)`);

            segDb.run(`CREATE TABLE IF NOT EXISTS segregated_meta (
                meta_key TEXT PRIMARY KEY,
                meta_val TEXT,
                updated_at TEXT NOT NULL
            )`, () => {
                seedInitialLocal0013IfNeeded();
            });
        });

        runSegregatedBackup();
        setInterval(runSegregatedBackup, 24 * 60 * 60 * 1000);
    }

    // Sincronismo vivo com Peças & Reposição (tecfag_pecas.db)
    async function syncLivePartsStatusForMachines(machines) {
        const reqIds = Array.from(new Set(
            machines.map(m => parseInt(m.linked_parts_req_id)).filter(n => Number.isInteger(n) && n > 0)
        ));
        const reqCodes = Array.from(new Set(
            machines.map(m => String(m.linked_parts_req_code || '').trim().toUpperCase()).filter(Boolean)
        ));
        if (reqIds.length === 0 && reqCodes.length === 0) return {};

        const liveMapByCode = {};
        const liveMapById = {};

        try {
            await withPartsDb(async (pdb) => {
                if (!pdb) return;
                const clauses = [`request_type LIKE '%SEGREGAD%'`, `client_name LIKE '%SEG-%'`];
                const params = [];
                if (reqIds.length > 0) {
                    clauses.push(`id IN (${reqIds.map(() => '?').join(',')})`);
                    params.push(...reqIds);
                }
                if (reqCodes.length > 0) {
                    clauses.push(`UPPER(req_code) IN (${reqCodes.map(() => '?').join(',')})`);
                    params.push(...reqCodes);
                }
                const allReqs = await pdb.pAll(
                    `SELECT id, req_code, stage, purchase_modality, po_reference, supplier_invoice,
                            tracking_code, linked_po_number, eta_date, arrived_at, shelf_location, updated_at
                     FROM parts_requests
                     WHERE ${clauses.join(' OR ')}`,
                    params
                );
                allReqs.forEach((r) => {
                    liveMapById[r.id] = r;
                    if (r.req_code) liveMapByCode[r.req_code.toUpperCase()] = r;
                });
            });
        } catch (e) {}

        // Auto-promover para Fila da Oficina se a solicitação vinculada em Peças & Reposição já chegou na Doca (6_DOCA_EXPEDICAO / 7_CONCLUIDO)
        const now = new Date().toISOString();
        for (const m of machines) {
            const live = (m.linked_parts_req_id && liveMapById[m.linked_parts_req_id]) ||
                (m.linked_parts_req_code && liveMapByCode[String(m.linked_parts_req_code).toUpperCase()]) ||
                null;
            if (!live) continue;
            m.live_parts_req = live;

            const isArrivedAtDock = (
                live.stage === '6_DOCA_EXPEDICAO' ||
                live.stage === '6_DOCA_ENTREGUE' ||
                live.stage === '7_CONCLUIDO' ||
                !!live.arrived_at
            );
            if (m.stage === '2_AGUARDANDO_CHEGADA' && isArrivedAtDock) {
                m.stage = '3_PECA_NA_CASA_OFICINA';
                m.stage_entry_at = now;
                await sRun(
                    `UPDATE segregated_machines SET stage = '3_PECA_NA_CASA_OFICINA', stage_entry_at = ?, updated_at = ? WHERE id = ?`,
                    [now, now, m.id]
                );
                await sRun(
                    `UPDATE segregated_missing_parts
                     SET part_status = 'NA_CASA_AGUARDANDO_MONTAGEM'
                     WHERE machine_id = ? AND part_status = 'PEDIDO_EM_ANDAMENTO'`,
                    [m.id]
                );
                await addSegTimeline(
                    m.id,
                    'sistema',
                    'DOCA_ARRIVED',
                    `🚨 Peça de reposição chegou na Doca (${live.req_code})! Máquina movida automaticamente para Fila da Oficina p/ recomposição.`
                );
            }
        }

        return { liveMapById, liveMapByCode };
    }

    // Criação automática de solicitação nativa em tecfag_pecas.db (Peças & Reposição)
    async function createNativePartsRequestFromSegregated(machine, missingPartsToOrder, user, urgency = 'MAQUINA_PARADA') {
        return withPartsDb(async (pdb) => {
            if (!pdb) {
                throw new Error('Banco de Peças & Reposição (tecfag_pecas.db) ainda não inicializado.');
            }
            const now = new Date().toISOString();
            const year = new Date().getFullYear();
            const lastReq = await pdb.pGet('SELECT id FROM parts_requests ORDER BY id DESC LIMIT 1');
            const nextReqNum = (lastReq ? lastReq.id : 0) + 1;
            const reqCode = `SOL-PEC-${year}-${String(nextReqNum).padStart(4, '0')}`;

            const allRoutesDefined = missingPartsToOrder.every(p => p.sourcing_route && p.sourcing_route !== 'DEFINIR');
            const initialStage = allRoutesDefined ? '2_COTACAO_FORNECEDOR' : '1_TRIAGEM_TECNICA';

            const insReq = await pdb.pRun(
                `INSERT INTO parts_requests (
                    req_code, stage, urgency, request_type,
                    client_name, client_cnpj, client_contact, client_phone, client_email, client_city_uf,
                    requester_username, requester_name,
                    machine_sku, machine_name, machine_serial, machine_vendor_model, machine_supplier_name,
                    usd_rate_snapshot, stage_entry_at, notes, created_at, updated_at
                ) VALUES (?, ?, ?, 'REPOSICAO_SEGREGADO', ?, '', 'Patrícia • Gestão de Segregados', '', '', 'Bauru - SP (Local 0013)', ?, ?, ?, ?, ?, ?, ?, 5.80, ?, ?, ?, ?)`,
                [
                    reqCode,
                    initialStage,
                    urgency,
                    `RECOMPOR MÁQUINA SEGREGADA ${machine.seg_code} (Local ${machine.erp_warehouse || '0013'})`,
                    user.username,
                    getFriendlyUserName(user.username),
                    machine.erp_sku || '',
                    machine.machine_name || '',
                    machine.serial_number || '',
                    machine.vendor_model || '',
                    machine.manufacturer || '',
                    now,
                    `Reposição obrigatória para recompor máquina segregada ${machine.seg_code} (${machine.erp_sku} - ${machine.machine_name}) armazenada no endereço ${machine.shelf_address || 'Local 0013'}.`,
                    now,
                    now
                ]
            );
            const requestId = insReq.lastID;

            for (const mp of missingPartsToOrder) {
                const lastCat = await pdb.pGet('SELECT id FROM parts_catalog ORDER BY id DESC LIMIT 1');
                const tempSku = `TMP-PEC-${String((lastCat ? lastCat.id : 0) + 1).padStart(4, '0')}`;
                const partSku = mp.part_erp_sku ? String(mp.part_erp_sku).trim().toUpperCase() : null;
                const route = mp.sourcing_route || 'DEFINIR';
                const fiscalOrigin = route === 'NACIONAL' ? '0' : '1';
                const ncm = (partSku && skuNcmMap && skuNcmMap[partSku]) ? skuNcmMap[partSku] : '8422.90.90';

                let catRow = null;
                if (partSku) {
                    catRow = await pdb.pGet('SELECT * FROM parts_catalog WHERE erp_sku = ?', [partSku]);
                }
                if (!catRow && machine.erp_sku) {
                    catRow = await pdb.pGet(
                        'SELECT * FROM parts_catalog WHERE parent_machine_sku = ? AND LOWER(name_pt) = LOWER(?)',
                        [machine.erp_sku, mp.part_name_pt]
                    );
                }

                let finalTempSku = tempSku;
                let catalogPartId = null;
                if (catRow) {
                    finalTempSku = catRow.temp_sku;
                    catalogPartId = catRow.id;
                    await pdb.pRun(
                        'UPDATE parts_catalog SET times_requested = COALESCE(times_requested, 1) + 1, updated_at = ? WHERE id = ?',
                        [now, catRow.id]
                    );
                } else {
                    const insCat = await pdb.pRun(
                        `INSERT INTO parts_catalog (
                            temp_sku, erp_sku, erp_registered_by, erp_registered_at,
                            name_pt, name_en, category,
                            parent_machine_sku, parent_machine_name, parent_vendor_model,
                            sourcing_policy, national_equivalent_spec,
                            intl_supplier_name, intl_part_number,
                            suggested_ncm, fiscal_origin, unit, weight_kg,
                            times_requested, notes, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`,
                        [
                            finalTempSku,
                            partSku,
                            partSku ? 'PRE_EXISTENTE_ERP' : null,
                            partSku ? now : null,
                            mp.part_name_pt,
                            mp.category || 'MECANICA',
                            machine.erp_sku || '',
                            machine.machine_name || '',
                            machine.vendor_model || '',
                            route,
                            machine.manufacturer || '',
                            mp.part_vendor_code || '',
                            ncm,
                            fiscalOrigin,
                            mp.unit || 'UN',
                            `Originado de ${machine.seg_code}`,
                            now,
                            now
                        ]
                    );
                    catalogPartId = insCat.lastID;
                }

                await pdb.pRun(
                    `INSERT INTO parts_request_items (
                        request_id, catalog_part_id, temp_sku, erp_sku, erp_registered,
                        part_name_pt, part_name_en, category, vendor_part_number,
                        qty, unit, sourcing_route,
                        intl_supplier_name, intl_usd_rate, intl_factor_1, intl_factor_2,
                        nat_markup_factor, suggested_ncm, fiscal_origin, item_notes,
                        item_machine_sku, item_machine_name, item_machine_vendor_model, item_machine_serial, item_machine_supplier
                    ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, 5.80, 2.0, 2.0, 2.0, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        requestId,
                        catalogPartId,
                        finalTempSku,
                        partSku,
                        partSku ? 1 : 0,
                        mp.part_name_pt,
                        mp.category || 'MECANICA',
                        mp.part_vendor_code || '',
                        parseFloat(mp.qty) || 1,
                        mp.unit || 'UN',
                        route,
                        machine.manufacturer || '',
                        ncm,
                        fiscalOrigin,
                        `Recompor ${machine.seg_code}${mp.unit_tag ? ' (' + mp.unit_tag + ')' : ''}${mp.notes ? ' • ' + mp.notes : ''}`,
                        machine.erp_sku || '',
                        machine.machine_name || '',
                        machine.vendor_model || '',
                        machine.serial_number || '',
                        machine.manufacturer || ''
                    ]
                );
            }

            await pdb.pRun(
                `INSERT INTO parts_timeline (request_id, username, user_display, event_type, message, created_at)
                 VALUES (?, ?, ?, 'CREATED', ?, ?)`,
                [
                    requestId,
                    user.username,
                    getFriendlyUserName(user.username),
                    `🛠️ Solicitação gerada automaticamente pelo Módulo de Máquinas Segregadas para recompor ${machine.seg_code} (${machine.erp_sku} - ${machine.machine_name}).`,
                    now
                ]
            );

            return { requestId, reqCode, initialStage };
        });
    }

    // Servir a SPA /segregados sempre sem cache
    app.get('/segregados', (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        res.sendFile(path.join(__dirname, 'segregados.html'));
    });

    const router = express.Router();
    const asyncSafe = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    // Guard consistente com configureRoleBasedMenus (bloqueia perfil RH sem acesso operacional fabril)
    router.use(authenticateToken, (req, res, next) => {
        const role = req.user && req.user.role ? String(req.user.role).toUpperCase() : '';
        if (role === 'RH' && !isMasterAdminUser(req.user)) {
            return res.status(403).json({ error: 'Acesso restrito aos setores operacionais, comerciais, compras e gerência.' });
        }
        next();
    });

    // 1. Perfil e Permissões do Usuário Logado
    router.get('/me', authenticateToken, asyncSafe(async (req, res) => {
        const canAuth = await canAuthorizeSegregation(req.user);
        const extraAuths = await getExtraAuthorizers();
        res.json({
            user: {
                username: req.user.username,
                role: req.user.role,
                display_name: getFriendlyUserName(req.user.username),
                is_patricia: isPatriciaUser(req.user),
                is_marcio: isMarcioUser(req.user),
                is_master_admin: isMasterAdminUser(req.user),
                can_authorize: canAuth
            },
            governance: {
                primary_authorizer: 'Patrícia (vendas6@tecfag.com.br) & Márcio Floriano (almoxarifado2@tecfag.com.br)',
                extra_authorizers: extraAuths
            }
        });
    }));

    // 2. Resumo leve para Badge no Menu Lateral do MRP
    router.get('/badge-summary', authenticateToken, asyncSafe(async (req, res) => {
        const stats = await sGet(
            `SELECT
                COALESCE(SUM(CASE WHEN stage NOT IN ('4_RECOMPOSTA_ESTOQUE', '5_RECUSADA_CANCELADA') THEN qty_segregated ELSE 0 END), 0) as active_units,
                COUNT(CASE WHEN stage NOT IN ('4_RECOMPOSTA_ESTOQUE', '5_RECUSADA_CANCELADA') AND qty_segregated > 0 THEN 1 END) as active_cards,
                COUNT(CASE WHEN stage = '0_AGUARDANDO_PATRICIA' OR auth_status = 'PENDENTE_PATRICIA' THEN 1 END) as pending_patricia,
                COUNT(CASE WHEN stage = '3_PECA_NA_CASA_OFICINA' AND workshop_ready_at IS NOT NULL THEN 1 END) as pending_release
             FROM segregated_machines`
        );
        const extraPendingParts = await sGet(
            `SELECT COUNT(*) as cnt FROM segregated_missing_parts WHERE part_status = 'AGUARDANDO_AUTORIZACAO'`
        );
        const isAuth = await canAuthorizeSegregation(req.user);
        const urgentForPatricia = (stats ? stats.pending_patricia + stats.pending_release : 0) + (extraPendingParts ? extraPendingParts.cnt : 0);

        res.json({
            active_units: stats ? Math.round(stats.active_units) : 0,
            active_cards: stats ? stats.active_cards : 0,
            urgent_patricia: urgentForPatricia,
            my_badge: isAuth && urgentForPatricia > 0 ? urgentForPatricia : (stats ? Math.round(stats.active_units) : 0),
            has_urgent_auth: urgentForPatricia > 0
        });
    }));

    // 3. Autocomplete de SKUs do ERP (catálogo completo skus.csv + products.json + Local 0013)
    router.get('/skus-lookup', authenticateToken, asyncSafe(async (req, res) => {
        const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
        const q = norm(req.query.q || '');
        const wantAll = req.query.all === '1' || req.query.all === 'true';
        const maxLimit = wantAll ? 5000 : Math.min(Math.max(parseInt(req.query.limit, 10) || 60, 10), 5000);
        const all = Object.values(erpSkusIndex);

        if (!q) {
            const sorted = all.slice().sort((a, b) => {
                const aMach = /^PA(?:MQ|AC)/i.test(a.sku) ? 0 : 1;
                const bMach = /^PA(?:MQ|AC)/i.test(b.sku) ? 0 : 1;
                if (aMach !== bMach) return aMach - bMach;
                return a.sku.localeCompare(b.sku);
            });
            return res.json(sorted.slice(0, maxLimit));
        }

        const tokens = q.split(/\s+/).filter(Boolean);
        const matches = all.filter((it) => {
            const hay = norm(`${it.sku} ${it.name} ${it.vendorCode || ''} ${it.manufacturer || ''}`);
            return tokens.every(t => hay.includes(t));
        }).slice(0, maxLimit);
        res.json(matches);
    }));

    // 4. Lookup de Solicitações existentes em Peças & Reposição
    router.get('/parts-requests-lookup', authenticateToken, asyncSafe(async (req, res) => {
        const q = String(req.query.q || '').toLowerCase().trim();
        const list = await withPartsDb(async (pdb) => {
            if (!pdb) return [];
            if (!q) {
                return pdb.pAll(
                    `SELECT id, req_code, stage, client_name, machine_sku, machine_name, po_reference, linked_po_number, eta_date
                     FROM parts_requests ORDER BY id DESC LIMIT 30`
                );
            }
            const like = `%${q}%`;
            return pdb.pAll(
                `SELECT id, req_code, stage, client_name, machine_sku, machine_name, po_reference, linked_po_number, eta_date
                 FROM parts_requests
                 WHERE LOWER(req_code) LIKE ? OR LOWER(client_name) LIKE ? OR LOWER(machine_sku) LIKE ? OR LOWER(machine_name) LIKE ?
                 ORDER BY id DESC LIMIT 30`,
                [like, like, like, like]
            );
        });
        res.json(list || []);
    }));

    // 5. Dashboard Completo (Cards + Peças Faltantes + KPIs + Curva ABC)
    router.get('/dashboard', authenticateToken, asyncSafe(async (req, res) => {
        const machines = await sAll(
            `SELECT * FROM segregated_machines ORDER BY total_cost_brl DESC, id ASC`
        );
        const allParts = await sAll(
            `SELECT * FROM segregated_missing_parts ORDER BY id ASC`
        );

        await syncLivePartsStatusForMachines(machines);

        const partsByMachine = {};
        allParts.forEach((p) => {
            if (!partsByMachine[p.machine_id]) partsByMachine[p.machine_id] = [];
            partsByMachine[p.machine_id].push(p);
        });

        let activeUnits = 0;
        let activeCards = 0;
        let frozenValueBrl = 0;
        let recoveredUnits = 0;
        let recoveredValueBrl = 0;
        let recoveredNewUnits = 0;
        let recoveredShowroomUnits = 0;
        let recoveredNewBrl = 0;
        let recoveredShowroomBrl = 0;
        let zeroCostCards = 0;
        let pendingPatriciaAuth = 0;
        let pendingDiagnosisCards = 0;
        let unpurchasedPartsCards = 0;
        let awaitingArrivalCards = 0;
        let readyWorkshopCards = 0;
        let pendingPatriciaRelease = 0;
        const manufacturerSummary = {};

        machines.forEach((m) => {
            m.missing_parts = partsByMachine[m.id] || [];
            m.missing_parts_total = m.missing_parts.length;
            m.missing_parts_installed = m.missing_parts.filter(p => p.part_status === 'INSTALADA_OK').length;
            m.missing_parts_unpurchased = m.missing_parts.filter(p => p.part_status === 'FALTA_COMPRAR').length;
            m.has_pending_extra_auth = m.missing_parts.some(p => p.part_status === 'AGUARDANDO_AUTORIZACAO');

            recoveredUnits += parseFloat(m.qty_recovered) || 0;
            recoveredValueBrl += parseFloat(m.recovered_value_brl) || 0;
            recoveredNewUnits += parseFloat(m.qty_recovered_new) || 0;
            recoveredShowroomUnits += parseFloat(m.qty_recovered_showroom) || 0;
            recoveredNewBrl += parseFloat(m.recovered_new_brl) || 0;
            recoveredShowroomBrl += parseFloat(m.recovered_showroom_brl) || 0;

            const isClosed = m.stage === '4_RECOMPOSTA_ESTOQUE' || m.stage === '5_RECUSADA_CANCELADA' || m.qty_segregated <= 0;
            if (!isClosed) {
                activeUnits += parseFloat(m.qty_segregated) || 0;
                activeCards += 1;
                frozenValueBrl += parseFloat(m.total_cost_brl) || 0;
                if ((parseFloat(m.unit_cost_brl) || 0) <= 0) zeroCostCards += 1;

                const mf = (m.manufacturer || 'SEM FABRICANTE INFORMADO').trim();
                if (!manufacturerSummary[mf]) {
                    manufacturerSummary[mf] = { manufacturer: mf, cards: 0, units: 0, value_brl: 0 };
                }
                manufacturerSummary[mf].cards += 1;
                manufacturerSummary[mf].units += parseFloat(m.qty_segregated) || 0;
                manufacturerSummary[mf].value_brl = +(manufacturerSummary[mf].value_brl + (parseFloat(m.total_cost_brl) || 0)).toFixed(2);
            }

            if (m.stage === '0_AGUARDANDO_PATRICIA' || m.auth_status === 'PENDENTE_PATRICIA' || m.has_pending_extra_auth) {
                pendingPatriciaAuth += 1;
            }
            if (m.stage === '1_DIAGNOSTICO_PECAS') {
                if (m.missing_parts.length === 0) pendingDiagnosisCards += 1;
                else unpurchasedPartsCards += 1;
            }
            if (m.stage === '2_AGUARDANDO_CHEGADA') awaitingArrivalCards += 1;
            if (m.stage === '3_PECA_NA_CASA_OFICINA') {
                readyWorkshopCards += 1;
                if (m.workshop_ready_at) pendingPatriciaRelease += 1;
            }
        });

        await refreshCachedSkuSegregatedMap();
        const canAuth = await canAuthorizeSegregation(req.user);

        res.json({
            machines,
            kpis: {
                active_units: +activeUnits.toFixed(2),
                active_cards: activeCards,
                frozen_value_brl: +frozenValueBrl.toFixed(2),
                recovered_units: +recoveredUnits.toFixed(2),
                recovered_value_brl: +recoveredValueBrl.toFixed(2),
                recovered_new_units: +recoveredNewUnits.toFixed(2),
                recovered_showroom_units: +recoveredShowroomUnits.toFixed(2),
                recovered_new_brl: +recoveredNewBrl.toFixed(2),
                recovered_showroom_brl: +recoveredShowroomBrl.toFixed(2),
                zero_cost_cards: zeroCostCards,
                pending_patricia_auth: pendingPatriciaAuth,
                pending_diagnosis_cards: pendingDiagnosisCards,
                unpurchased_parts_cards: unpurchasedPartsCards,
                awaiting_arrival_cards: awaitingArrivalCards,
                ready_workshop_cards: readyWorkshopCards,
                pending_patricia_release: pendingPatriciaRelease
            },
            manufacturers: Object.values(manufacturerSummary).sort((a, b) => b.value_brl - a.value_brl || b.units - a.units),
            permissions: {
                can_authorize: canAuth,
                is_patricia: isPatriciaUser(req.user),
                is_marcio: isMarcioUser(req.user),
                is_master_admin: isMasterAdminUser(req.user)
            }
        });
    }));

    // 6. Detalhes Completos de uma Máquina Segregada
    router.get('/machines/:id', authenticateToken, asyncSafe(async (req, res) => {
        const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
        if (!machine) return res.status(404).json({ error: 'Máquina segregada não encontrada.' });

        await syncLivePartsStatusForMachines([machine]);
        const missingParts = await sAll('SELECT * FROM segregated_missing_parts WHERE machine_id = ? ORDER BY id ASC', [machine.id]);
        const releases = await sAll('SELECT * FROM segregated_releases WHERE machine_id = ? ORDER BY id DESC', [machine.id]);
        const timeline = await sAll('SELECT * FROM segregated_timeline WHERE machine_id = ? ORDER BY id DESC', [machine.id]);
        const canAuth = await canAuthorizeSegregation(req.user);

        res.json({
            machine,
            missing_parts: missingParts,
            releases,
            timeline,
            permissions: {
                can_authorize: canAuth,
                is_patricia: isPatriciaUser(req.user),
                is_marcio: isMarcioUser(req.user),
                is_master_admin: isMasterAdminUser(req.user)
            }
        });
    }));

    // 7. Abrir Nova Solicitação de Retirada / Segregar Máquina
    router.post('/machines', authenticateToken, asyncSafe(async (req, res) => {
        const {
            erp_sku,
            machine_name,
            vendor_model = '',
            manufacturer = '',
            serial_number = '',
            qty_segregated = 1,
            unit_cost_brl = 0,
            erp_warehouse = '0013',
            shelf_address = '',
            withdrawal_reason = '',
            beneficiary_client = '',
            priority = 'NORMAL',
            notes = '',
            auto_create_parts_req = false,
            missing_parts = []
        } = req.body;

        const cleanSku = String(erp_sku || '').trim().toUpperCase();
        const erpRef = erpSkusIndex[cleanSku];
        const finalName = String(machine_name || '').trim() || (erpRef ? erpRef.name : '');
        if (!cleanSku || !finalName) {
            return res.status(400).json({ error: 'Informe o SKU ERP e a descrição da máquina a ser segregada.' });
        }
        if (!Array.isArray(missing_parts) || missing_parts.filter(p => p && String(p.part_name_pt || '').trim()).length === 0) {
            return res.status(400).json({ error: 'Informe ao menos 1 peça que será retirada desta máquina para evitar segregação sem rastreio.' });
        }

        const qty = Math.max(1, parseFloat(qty_segregated) || 1);
        const unitCost = Math.max(0, parseFloat(unit_cost_brl) || 0);
        const totalCost = +(qty * unitCost).toFixed(2);
        const finalVendor = String(vendor_model || '').trim() || (erpRef ? erpRef.vendorCode : '');
        const finalManuf = String(manufacturer || '').trim() || (erpRef ? erpRef.manufacturer : '');

        const now = new Date().toISOString();
        const segCode = await generateNextSegCode();

        // Regra de Governança: Independente de quem abriu a solicitação (inclusive Admin, Márcio ou Patrícia),
        // todo novo card nasce obrigatoriamente na Etapa 1 (Aguardando Patrícia / Márcio / Admin) para aprovação formal.
        const authStatus = 'PENDENTE_PATRICIA';
        const initialStage = '0_AGUARDANDO_PATRICIA';
        const autoOrderPref = auto_create_parts_req ? 1 : 0;

        const ins = await sRun(
            `INSERT INTO segregated_machines (
                seg_code, stage, origin_source,
                erp_sku, machine_name, vendor_model, manufacturer, serial_number,
                qty_initial, qty_segregated, qty_recovered,
                unit_cost_brl, total_cost_brl, recovered_value_brl,
                erp_warehouse, item_type, unit, shelf_address,
                withdrawal_reason, beneficiary_client,
                requested_by, requested_by_display, requested_at,
                auth_status, authorized_by, authorized_by_display, authorized_at,
                priority, notes, auto_order_on_approve, stage_entry_at, created_at, updated_at
            ) VALUES (?, ?, 'SOLICITACAO_NOVA', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, 'PA', 'UN', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
            [
                segCode,
                initialStage,
                cleanSku,
                finalName,
                finalVendor,
                finalManuf,
                String(serial_number || '').trim(),
                qty,
                qty,
                unitCost,
                totalCost,
                String(erp_warehouse || '0013').trim(),
                String(shelf_address || '').trim(),
                String(withdrawal_reason || '').trim(),
                String(beneficiary_client || '').trim(),
                req.user.username,
                getFriendlyUserName(req.user.username),
                now,
                authStatus,
                priority,
                String(notes || '').trim(),
                autoOrderPref,
                now,
                now,
                now
            ]
        );
        const machineId = ins.lastID;

        for (const rawP of missing_parts) {
            const pName = String(rawP.part_name_pt || '').trim();
            if (!pName) continue;
            await sRun(
                `INSERT INTO segregated_missing_parts (
                    machine_id, unit_tag, part_erp_sku, part_name_pt, part_vendor_code,
                    category, qty, unit, sourcing_route, part_status,
                    dest_client_or_os, withdrawn_by, withdrawn_at,
                    authorized_by, authorized_at, notes
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'AGUARDANDO_AUTORIZACAO', ?, ?, ?, NULL, NULL, ?)`,
                [
                    machineId,
                    String(rawP.unit_tag || '').trim(),
                    String(rawP.part_erp_sku || '').trim().toUpperCase(),
                    pName,
                    String(rawP.part_vendor_code || '').trim(),
                    rawP.category || 'MECANICA',
                    Math.max(1, parseFloat(rawP.qty) || 1),
                    rawP.unit || 'UN',
                    rawP.sourcing_route || 'DEFINIR',
                    String(rawP.dest_client_or_os || beneficiary_client || '').trim(),
                    getFriendlyUserName(req.user.username),
                    now,
                    String(rawP.notes || '').trim()
                ]
            );
        }

        await addSegTimeline(
            machineId,
            req.user,
            'PENDING_PATRICIA',
            `⏳ Solicitação de retirada aberta por ${getFriendlyUserName(req.user.username)} e posicionada na Etapa 1 (Aguardando Autorização de Patrícia / Márcio Floriano / Admin). Destino: ${beneficiary_client || withdrawal_reason || 'Não informado'}.`
        );

        await refreshCachedSkuSegregatedMap();
        const fresh = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [machineId]);
        res.json({ success: true, machine: fresh });
    }));

    // 8. Autorizar ou Recusar Segregação (Patrícia, Márcio Floriano + Master Admins)
    router.post('/machines/:id/authorize', authenticateToken, asyncSafe(async (req, res) => {
        if (!(await canAuthorizeSegregation(req.user))) {
            return res.status(403).json({ error: 'Acesso restrito: Somente Patrícia, Márcio Floriano ou Diretoria/Admin podem autorizar segregação e retirada de peças.' });
        }
        return withMachineLock(req.params.id, async () => {
            const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
            if (!machine) return res.status(404).json({ error: 'Máquina não encontrada.' });

            const { action = 'APPROVE', rejection_reason = '', auto_create_parts_req = true } = req.body;
            const now = new Date().toISOString();

            if (action === 'REJECT') {
                await sRun(
                    `UPDATE segregated_machines
                     SET auth_status = 'RECUSADO', stage = '5_RECUSADA_CANCELADA', rejection_reason = ?,
                         authorized_by = ?, authorized_by_display = ?, authorized_at = ?, stage_entry_at = ?, updated_at = ?
                     WHERE id = ?`,
                    [
                        String(rejection_reason || 'Recusado pela gestão').trim(),
                        req.user.username,
                        getFriendlyUserName(req.user.username),
                        now,
                        now,
                        now,
                        machine.id
                    ]
                );
                await addSegTimeline(
                    machine.id,
                    req.user,
                    'REJECTED',
                    `🚫 Solicitação de segregação RECUSADA por ${getFriendlyUserName(req.user.username)}. Motivo: ${rejection_reason || 'Não autorizado'}.`
                );
                await refreshCachedSkuSegregatedMap();
                return res.json({ success: true });
            }

            // Aprovar máquina e quaisquer peças extras pendentes de autorização
            const nextStage = machine.stage === '0_AGUARDANDO_PATRICIA' ? '1_DIAGNOSTICO_PECAS' : machine.stage;
            await sRun(
                `UPDATE segregated_machines
                 SET auth_status = 'AUTORIZADO', stage = ?, authorized_by = ?, authorized_by_display = ?, authorized_at = ?,
                     stage_entry_at = ?, updated_at = ?
                 WHERE id = ?`,
                [nextStage, req.user.username, getFriendlyUserName(req.user.username), now, now, now, machine.id]
            );
            await sRun(
                `UPDATE segregated_missing_parts
                 SET part_status = 'FALTA_COMPRAR', authorized_by = ?, authorized_at = ?
                 WHERE machine_id = ? AND part_status = 'AGUARDANDO_AUTORIZACAO'`,
                [getFriendlyUserName(req.user.username), now, machine.id]
            );
            await addSegTimeline(
                machine.id,
                req.user,
                'APPROVED',
                `✅ Retirada de peça AUTORIZADA por ${getFriendlyUserName(req.user.username)}.`
            );

            let createdReq = null;
            if (auto_create_parts_req) {
                const unpurchased = await sAll(
                    `SELECT * FROM segregated_missing_parts WHERE machine_id = ? AND part_status = 'FALTA_COMPRAR'`,
                    [machine.id]
                );
                if (unpurchased.length > 0) {
                    try {
                        const updatedMachine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [machine.id]);
                        createdReq = await createNativePartsRequestFromSegregated(updatedMachine, unpurchased, req.user);
                        if (createdReq) {
                            await sRun(
                                `UPDATE segregated_machines
                                 SET stage = '2_AGUARDANDO_CHEGADA', linked_parts_req_id = ?, linked_parts_req_code = ?, stage_entry_at = ?, updated_at = ?
                                 WHERE id = ?`,
                                [createdReq.requestId, createdReq.reqCode, now, now, machine.id]
                            );
                            await sRun(
                                `UPDATE segregated_missing_parts
                                 SET part_status = 'PEDIDO_EM_ANDAMENTO', linked_parts_req_id = ?, linked_parts_req_code = ?
                                 WHERE machine_id = ? AND part_status = 'FALTA_COMPRAR'`,
                                [createdReq.requestId, createdReq.reqCode, machine.id]
                            );
                            await addSegTimeline(
                                machine.id,
                                req.user,
                                'PARTS_ORDER_CREATED',
                                `🛒 Pedido de reposição ${createdReq.reqCode} aberto automaticamente em Peças & Reposição após autorização.`
                            );
                        }
                    } catch (e) {
                        console.warn('[SEGREGADOS AUTO PARTS ERR]:', e.message);
                    }
                }
            }

            await refreshCachedSkuSegregatedMap();
            return res.json({ success: true, created_parts_request: createdReq });
        });
    }));

    // 9. Atualizar Dados Cadastrais da Máquina Segregada
    router.put('/machines/:id', authenticateToken, asyncSafe(async (req, res) => {
        const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
        if (!machine) return res.status(404).json({ error: 'Máquina não encontrada.' });

        const {
            serial_number,
            shelf_address,
            vendor_model,
            manufacturer,
            unit_cost_brl,
            priority,
            withdrawal_reason,
            beneficiary_client,
            linked_po_or_container,
            eta_date,
            notes
        } = req.body;

        const nextUnitCost = unit_cost_brl !== undefined ? Math.max(0, parseFloat(unit_cost_brl) || 0) : machine.unit_cost_brl;
        const nextTotalCost = +(machine.qty_segregated * nextUnitCost).toFixed(2);
        const now = new Date().toISOString();

        await sRun(
            `UPDATE segregated_machines
             SET serial_number = ?, shelf_address = ?, vendor_model = ?, manufacturer = ?,
                 unit_cost_brl = ?, total_cost_brl = ?, priority = ?,
                 withdrawal_reason = ?, beneficiary_client = ?,
                 linked_po_or_container = ?, eta_date = ?, notes = ?, updated_at = ?
             WHERE id = ?`,
            [
                serial_number !== undefined ? String(serial_number).trim() : machine.serial_number,
                shelf_address !== undefined ? String(shelf_address).trim() : machine.shelf_address,
                vendor_model !== undefined ? String(vendor_model).trim() : machine.vendor_model,
                manufacturer !== undefined ? String(manufacturer).trim() : machine.manufacturer,
                nextUnitCost,
                nextTotalCost,
                priority || machine.priority,
                withdrawal_reason !== undefined ? String(withdrawal_reason).trim() : machine.withdrawal_reason,
                beneficiary_client !== undefined ? String(beneficiary_client).trim() : machine.beneficiary_client,
                linked_po_or_container !== undefined ? String(linked_po_or_container).trim() : machine.linked_po_or_container,
                eta_date !== undefined ? String(eta_date).trim() : machine.eta_date,
                notes !== undefined ? String(notes).trim() : machine.notes,
                now,
                machine.id
            ]
        );
        await addSegTimeline(machine.id, req.user, 'UPDATED', 'Ficha técnica / localização da máquina atualizada.');
        res.json({ success: true });
    }));

    // 9.B Excluir Card de Máquina Segregada (Exclusivo Admin Master: Gilson / Admin)
    router.delete('/machines/:id', authenticateToken, asyncSafe(async (req, res) => {
        if (!isMasterAdminUser(req.user)) {
            return res.status(403).json({ error: '🔒 Acesso restrito: Somente o Administrador Master (Gilson / Admin) pode excluir um card.' });
        }
        return withMachineLock(req.params.id, async () => {
            const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
            if (!machine) return res.status(404).json({ error: 'Card de máquina segregada não encontrado.' });

            const deleteLinkedParts = req.query.delete_linked_parts_req === '1' || (req.body && req.body.delete_linked_parts_req === true);
            let deletedPartsReqCode = null;

            if (deleteLinkedParts && (machine.linked_parts_req_id || machine.linked_parts_req_code)) {
                try {
                    await withPartsDb(async (pdb) => {
                        if (!pdb) return;
                        let targetReq = null;
                        if (machine.linked_parts_req_id) {
                            targetReq = await pdb.pGet('SELECT id, req_code, request_type FROM parts_requests WHERE id = ?', [machine.linked_parts_req_id]);
                        }
                        if (!targetReq && machine.linked_parts_req_code) {
                            targetReq = await pdb.pGet('SELECT id, req_code, request_type FROM parts_requests WHERE req_code = ?', [machine.linked_parts_req_code]);
                        }
                        if (targetReq && targetReq.request_type === 'REPOSICAO_SEGREGADO') {
                            await pdb.pRun('DELETE FROM parts_request_items WHERE request_id = ?', [targetReq.id]).catch(() => {});
                            await pdb.pRun('DELETE FROM parts_timeline WHERE request_id = ?', [targetReq.id]).catch(() => {});
                            await pdb.pRun('DELETE FROM parts_requests WHERE id = ?', [targetReq.id]);
                            deletedPartsReqCode = targetReq.req_code;
                        }
                    });
                } catch (e) {
                    console.warn('[SEGREGADOS DELETE LINKED PARTS WARN]:', e.message);
                }
            }

            await sRun('DELETE FROM segregated_missing_parts WHERE machine_id = ?', [machine.id]);
            await sRun('DELETE FROM segregated_releases WHERE machine_id = ?', [machine.id]);
            await sRun('DELETE FROM segregated_timeline WHERE machine_id = ?', [machine.id]);
            await sRun('DELETE FROM segregated_machines WHERE id = ?', [machine.id]);

            await refreshCachedSkuSegregatedMap();
            return res.json({
                success: true,
                deleted_seg_code: machine.seg_code,
                deleted_linked_parts_req: deletedPartsReqCode
            });
        });
    }));

    // 10. Adicionar Peça Faltante (Mapeamento do Passivo 0013 ou Solicitação de Nova Retirada Extra)
    router.post('/machines/:id/parts', authenticateToken, asyncSafe(async (req, res) => {
        const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
        if (!machine) return res.status(404).json({ error: 'Máquina não encontrada.' });

        const {
            mode = 'DIAGNOSIS_MAPPING', // 'DIAGNOSIS_MAPPING' (mapear o que já faltava no 0013) | 'NEW_WITHDRAWAL' (tirar mais uma peça hoje!)
            unit_tag = '',
            part_erp_sku = '',
            part_name_pt,
            part_vendor_code = '',
            category = 'MECANICA',
            qty = 1,
            unit = 'UN',
            sourcing_route = 'DEFINIR',
            dest_client_or_os = '',
            notes = ''
        } = req.body;

        const cleanName = String(part_name_pt || '').trim();
        if (!cleanName) return res.status(400).json({ error: 'Informe o nome/descrição da peça faltante.' });

        const now = new Date().toISOString();

        // Toda NOVA retirada de peça hoje exige autorização formal na Etapa 1, independente de quem abriu!
        const requiresPatricia = (mode === 'NEW_WITHDRAWAL');
        const partStatus = requiresPatricia ? 'AGUARDANDO_AUTORIZACAO' : 'FALTA_COMPRAR';

        await sRun(
            `INSERT INTO segregated_missing_parts (
                machine_id, unit_tag, part_erp_sku, part_name_pt, part_vendor_code,
                category, qty, unit, sourcing_route, part_status,
                dest_client_or_os, withdrawn_by, withdrawn_at,
                authorized_by, authorized_at, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                machine.id,
                String(unit_tag || '').trim(),
                String(part_erp_sku || '').trim().toUpperCase(),
                cleanName,
                String(part_vendor_code || '').trim(),
                category,
                Math.max(1, parseFloat(qty) || 1),
                unit,
                sourcing_route,
                partStatus,
                String(dest_client_or_os || '').trim(),
                getFriendlyUserName(req.user.username),
                now,
                requiresPatricia ? null : getFriendlyUserName(req.user.username),
                requiresPatricia ? null : now,
                String(notes || '').trim()
            ]
        );

        // Se a máquina já estava na etapa 2 ou 3 mas descobriu-se/retirou-se mais uma peça que falta comprar, volta para atenção se necessário
        if (!requiresPatricia && (machine.stage === '3_PECA_NA_CASA_OFICINA')) {
            await sRun(`UPDATE segregated_machines SET stage = '1_DIAGNOSTICO_PECAS', stage_entry_at = ?, updated_at = ? WHERE id = ?`, [now, now, machine.id]);
        } else {
            await sRun(`UPDATE segregated_machines SET updated_at = ? WHERE id = ?`, [now, machine.id]);
        }

        await addSegTimeline(
            machine.id,
            req.user,
            requiresPatricia ? 'EXTRA_PART_PENDING' : 'PART_MAPPED',
            requiresPatricia
                ? `⏳ Nova retirada solicitada na máquina (${qty}x ${cleanName}${dest_client_or_os ? ' p/ ' + dest_client_or_os : ''}) — aguardando autorização da Patrícia.`
                : `🔩 Peça faltante registrada: ${qty}x ${cleanName}${unit_tag ? ' [' + unit_tag + ']' : ''}${dest_client_or_os ? ' (Destino: ' + dest_client_or_os + ')' : ''}.`
        );

        res.json({ success: true, requires_patricia_authorization: requiresPatricia });
    }));

    // 11. Atualizar Status / Rota / Instalação de uma Peça Faltante
    router.put('/machines/:id/parts/:partId', authenticateToken, asyncSafe(async (req, res) => {
        const part = await sGet('SELECT * FROM segregated_missing_parts WHERE id = ? AND machine_id = ?', [req.params.partId, req.params.id]);
        if (!part) return res.status(404).json({ error: 'Peça não encontrada nesta máquina.' });

        const {
            part_status,
            sourcing_route,
            po_or_supplier_ref,
            eta_date,
            unit_tag,
            qty,
            notes
        } = req.body;

        if (part.part_status === 'AGUARDANDO_AUTORIZACAO' && part_status && part_status !== 'AGUARDANDO_AUTORIZACAO') {
            if (!(await canAuthorizeSegregation(req.user))) {
                return res.status(403).json({ error: 'Somente Patrícia ou Márcio Floriano podem autorizar esta retirada adicional de peça.' });
            }
        }

        const now = new Date().toISOString();
        const nextStatus = part_status || part.part_status;
        const installedBy = nextStatus === 'INSTALADA_OK' ? (part.installed_by || getFriendlyUserName(req.user.username)) : null;
        const installedAt = nextStatus === 'INSTALADA_OK' ? (part.installed_at || now) : null;

        await sRun(
            `UPDATE segregated_missing_parts
             SET part_status = ?, sourcing_route = ?, po_or_supplier_ref = ?, eta_date = ?,
                 unit_tag = ?, qty = ?, notes = ?, installed_by = ?, installed_at = ?
             WHERE id = ?`,
            [
                nextStatus,
                sourcing_route || part.sourcing_route,
                po_or_supplier_ref !== undefined ? String(po_or_supplier_ref).trim() : part.po_or_supplier_ref,
                eta_date !== undefined ? String(eta_date).trim() : part.eta_date,
                unit_tag !== undefined ? String(unit_tag).trim() : part.unit_tag,
                qty !== undefined ? Math.max(1, parseFloat(qty) || 1) : part.qty,
                notes !== undefined ? String(notes).trim() : part.notes,
                installedBy,
                installedAt,
                part.id
            ]
        );

        if (nextStatus !== part.part_status) {
            await addSegTimeline(
                req.params.id,
                req.user,
                'PART_STATUS',
                `🔩 Peça "${part.part_name_pt}" atualizada para: ${nextStatus}.`
            );
        }
        res.json({ success: true });
    }));

    // 12. Remover Peça Faltante Lançada por Engano
    router.delete('/machines/:id/parts/:partId', authenticateToken, asyncSafe(async (req, res) => {
        const part = await sGet('SELECT * FROM segregated_missing_parts WHERE id = ? AND machine_id = ?', [req.params.partId, req.params.id]);
        if (!part) return res.status(404).json({ error: 'Peça não encontrada.' });

        const canAuth = await canAuthorizeSegregation(req.user);
        if (!canAuth && part.part_status !== 'FALTA_COMPRAR' && part.part_status !== 'AGUARDANDO_AUTORIZACAO') {
            return res.status(403).json({ error: 'Somente Patrícia, Márcio Floriano ou Admin podem remover uma peça que já possui compra em andamento.' });
        }

        await sRun('DELETE FROM segregated_missing_parts WHERE id = ?', [part.id]);
        await addSegTimeline(req.params.id, req.user, 'PART_REMOVED', `🗑️ Item "${part.part_name_pt}" removido da lista de pendências.`);
        res.json({ success: true });
    }));

    // 13. Gerar Solicitação Automática no Módulo de Peças & Reposição (SOL-PEC-...)
    router.post('/machines/:id/create-parts-request', authenticateToken, asyncSafe(async (req, res) => {
        return withMachineLock(req.params.id, async () => {
            const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
            if (!machine) return res.status(404).json({ error: 'Máquina não encontrada.' });
            if (machine.auth_status === 'PENDENTE_PATRICIA') {
                return res.status(400).json({ error: 'Esta segregação ainda aguarda autorização de Patrícia / Márcio antes de gerar compra.' });
            }

            const unpurchased = await sAll(
                `SELECT * FROM segregated_missing_parts WHERE machine_id = ? AND part_status = 'FALTA_COMPRAR'`,
                [machine.id]
            );
            if (unpurchased.length === 0) {
                return res.status(400).json({ error: 'Adicione ao menos 1 peça com status "Falta Comprar" antes de gerar o pedido em Peças & Reposição.' });
            }

            const { urgency = 'MAQUINA_PARADA' } = req.body;
            const created = await createNativePartsRequestFromSegregated(machine, unpurchased, req.user, urgency);
            if (!created) {
                return res.status(500).json({ error: 'Não foi possível conectar ao banco de Peças & Reposição.' });
            }

            const now = new Date().toISOString();
            await sRun(
                `UPDATE segregated_machines
                 SET stage = '2_AGUARDANDO_CHEGADA', linked_parts_req_id = ?, linked_parts_req_code = ?, stage_entry_at = ?, updated_at = ?
                 WHERE id = ?`,
                [created.requestId, created.reqCode, now, now, machine.id]
            );
            await sRun(
                `UPDATE segregated_missing_parts
                 SET part_status = 'PEDIDO_EM_ANDAMENTO', linked_parts_req_id = ?, linked_parts_req_code = ?
                 WHERE machine_id = ? AND part_status = 'FALTA_COMPRAR'`,
                [created.requestId, created.reqCode, machine.id]
            );
            await addSegTimeline(
                machine.id,
                req.user,
                'PARTS_ORDER_CREATED',
                `🛒 Pedido ${created.reqCode} gerado automaticamente em Peças & Reposição (${unpurchased.length} item(ns))! Máquina movida para "Aguardando Chegada da Peça".`
            );

            return res.json({ success: true, created });
        });
    }));

    // 14. Vincular a um Pedido SOL-PEC Já Existente em Peças & Reposição
    router.post('/machines/:id/link-parts-request', authenticateToken, asyncSafe(async (req, res) => {
        const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
        if (!machine) return res.status(404).json({ error: 'Máquina não encontrada.' });

        const { req_code } = req.body;
        const cleanCode = String(req_code || '').trim().toUpperCase();
        if (!cleanCode) return res.status(400).json({ error: 'Informe o código SOL-PEC para vincular.' });

        const found = await withPartsDb(async (pdb) => {
            if (!pdb) return null;
            return pdb.pGet('SELECT id, req_code, stage, eta_date, arrived_at, po_reference, linked_po_number FROM parts_requests WHERE UPPER(req_code) = ?', [cleanCode]);
        });
        if (!found) {
            return res.status(404).json({ error: `Solicitação "${cleanCode}" não encontrada em Peças & Reposição.` });
        }

        const isArrived = found.stage === '6_DOCA_EXPEDICAO' || found.stage === '6_DOCA_ENTREGUE' || found.stage === '7_CONCLUIDO' || !!found.arrived_at;
        const now = new Date().toISOString();
        const nextStage = isArrived ? '3_PECA_NA_CASA_OFICINA' : '2_AGUARDANDO_CHEGADA';
        await sRun(
            `UPDATE segregated_machines
             SET linked_parts_req_id = ?, linked_parts_req_code = ?, eta_date = COALESCE(NULLIF(?, ''), eta_date),
                 stage = CASE WHEN stage IN ('1_DIAGNOSTICO_PECAS', '2_AGUARDANDO_CHEGADA') THEN ? ELSE stage END,
                 stage_entry_at = ?, updated_at = ?
             WHERE id = ?`,
            [found.id, found.req_code, found.eta_date || '', nextStage, now, now, machine.id]
        );
        await sRun(
            `UPDATE segregated_missing_parts
             SET part_status = ?, linked_parts_req_id = ?, linked_parts_req_code = ?
             WHERE machine_id = ? AND part_status IN ('FALTA_COMPRAR', 'PEDIDO_EM_ANDAMENTO')`,
            [
                isArrived ? 'NA_CASA_AGUARDANDO_MONTAGEM' : 'PEDIDO_EM_ANDAMENTO',
                found.id,
                found.req_code,
                machine.id
            ]
        );
        await addSegTimeline(machine.id, req.user, 'LINKED_PARTS_ORDER', `🔗 Vinculada à solicitação ${found.req_code} de Peças & Reposição.`);
        res.json({ success: true, linked: found });
    }));

    // 15. Desmembrar Unidade Individual de um Lote (Ex: 1 unidade de um saldo de 5 un. p/ tratar Nº de Série separado)
    router.post('/machines/:id/split-unit', authenticateToken, asyncSafe(async (req, res) => {
        return withMachineLock(req.params.id, async () => {
            const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
            if (!machine) return res.status(404).json({ error: 'Máquina não encontrada.' });
            if (machine.qty_segregated <= 1) {
                return res.status(400).json({ error: 'Este card já possui apenas 1 unidade.' });
            }

            const { split_qty = 1, serial_number = '', shelf_address = '', notes = '' } = req.body;
            const qtyToSplit = Math.min(machine.qty_segregated - 1, Math.max(1, parseInt(split_qty) || 1));
            const remQty = +(machine.qty_segregated - qtyToSplit).toFixed(2);
            const remCost = +(remQty * machine.unit_cost_brl).toFixed(2);
            const newCost = +(qtyToSplit * machine.unit_cost_brl).toFixed(2);
            const now = new Date().toISOString();
            const newSegCode = await generateNextSegCode();

            await sRun(
                `UPDATE segregated_machines SET qty_segregated = ?, total_cost_brl = ?, updated_at = ? WHERE id = ?`,
                [remQty, remCost, now, machine.id]
            );

            const ins = await sRun(
                `INSERT INTO segregated_machines (
                    seg_code, stage, origin_source,
                    erp_sku, machine_name, vendor_model, manufacturer, serial_number,
                    qty_initial, qty_segregated, qty_recovered,
                    unit_cost_brl, total_cost_brl, recovered_value_brl,
                    erp_warehouse, item_type, unit, shelf_address,
                    withdrawal_reason, beneficiary_client,
                    requested_by, requested_by_display, requested_at,
                    auth_status, authorized_by, authorized_by_display, authorized_at,
                    priority, notes, stage_entry_at, created_at, updated_at
                ) VALUES (?, '1_DIAGNOSTICO_PECAS', 'DESMEMBRADO', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, ?, ?, '', ?, ?, ?, 'AUTORIZADO', ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    newSegCode,
                    machine.erp_sku,
                    machine.machine_name,
                    machine.vendor_model,
                    machine.manufacturer,
                    String(serial_number || '').trim(),
                    qtyToSplit,
                    qtyToSplit,
                    machine.unit_cost_brl,
                    newCost,
                    machine.erp_warehouse,
                    machine.item_type,
                    machine.unit,
                    String(shelf_address || machine.shelf_address || '').trim(),
                    `Desmembrado de ${machine.seg_code}`,
                    req.user.username,
                    getFriendlyUserName(req.user.username),
                    now,
                    machine.authorized_by || 'patricia',
                    machine.authorized_by_display || 'Patrícia',
                    machine.authorized_at || now,
                    machine.priority,
                    String(notes || '').trim(),
                    now,
                    now,
                    now
                ]
            );

            await addSegTimeline(machine.id, req.user, 'SPLIT', `✂️ Desmembrada(s) ${qtyToSplit} un. para o novo card individual ${newSegCode} (Saldo restante neste card: ${remQty} un.).`);
            await addSegTimeline(ins.lastID, req.user, 'SPLIT_NEW', `✂️ Card individual criado a partir do lote ${machine.seg_code}${serial_number ? ' • Nº Série: ' + serial_number : ''}.`);
            await refreshCachedSkuSegregatedMap();

            return res.json({ success: true, new_machine_id: ins.lastID, new_seg_code: newSegCode });
        });
    }));

    // 16. Oficina Marca Máquina como Remontada & Testada (Pronta p/ Patrícia liberar saída do Local 0013)
    router.post('/machines/:id/workshop-complete', authenticateToken, asyncSafe(async (req, res) => {
        const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
        if (!machine) return res.status(404).json({ error: 'Máquina não encontrada.' });

        const { workshop_notes = '' } = req.body;
        const now = new Date().toISOString();

        await sRun(
            `UPDATE segregated_machines
             SET stage = '3_PECA_NA_CASA_OFICINA', workshop_ready_by = ?, workshop_ready_at = ?, workshop_notes = ?, updated_at = ?
             WHERE id = ?`,
            [getFriendlyUserName(req.user.username), now, String(workshop_notes || '').trim(), now, machine.id]
        );
        await sRun(
            `UPDATE segregated_missing_parts
             SET part_status = 'INSTALADA_OK', installed_by = COALESCE(installed_by, ?), installed_at = COALESCE(installed_at, ?)
             WHERE machine_id = ?`,
            [getFriendlyUserName(req.user.username), now, machine.id]
        );
        await addSegTimeline(
            machine.id,
            req.user,
            'WORKSHOP_DONE',
            `🔧 Oficina concluiu a recomposição e teste da máquina (${getFriendlyUserName(req.user.username)}). Aguardando validação da Patrícia para baixa/saída do Local 0013.${workshop_notes ? ' Obs: ' + workshop_notes : ''}`
        );

        res.json({ success: true });
    }));

    // 17. Autorizar Baixa / Retorno ao Estoque com Avaliação Obrigatória (Patrícia / Márcio): Máquina Nova vs Show Room (Local 0014)
    router.post('/machines/:id/release-to-stock', authenticateToken, asyncSafe(async (req, res) => {
        if (!(await canAuthorizeSegregation(req.user))) {
            return res.status(403).json({ error: 'Acesso restrito: Somente Patrícia, Márcio Floriano ou Diretoria/Admin podem autorizar e classificar o retorno da máquina do Local 0013.' });
        }
        return withMachineLock(req.params.id, async () => {
            const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
            if (!machine) return res.status(404).json({ error: 'Máquina não encontrada.' });
            if (machine.stage === '4_RECOMPOSTA_ESTOQUE' || machine.qty_segregated <= 0) {
                return res.status(400).json({ error: 'Esta máquina já foi 100% liberada do Local 0013.' });
            }

            const {
                qty_released,
                release_destination,
                condition_notes = '',
                erp_transfer_note = ''
            } = req.body;

            if (!release_destination || !['ESTOQUE_NOVA', 'SHOWROOM_0014'].includes(release_destination)) {
                return res.status(400).json({
                    error: 'Avaliação obrigatória: Selecione se a máquina volta para o "Estoque de Máquinas Novas" ou para "Máquina de Show Room (Local 0014)".'
                });
            }
            const cleanCondNotes = String(condition_notes || '').trim();
            if (release_destination === 'SHOWROOM_0014' && !cleanCondNotes) {
                return res.status(400).json({
                    error: 'Ao classificar como "Máquina de Show Room (Local 0014)", informe brevemente o detalhe estético observado (ex: pequenos riscos na carenagem / marcas de armazenagem).'
                });
            }

            const isShowroom = release_destination === 'SHOWROOM_0014';
            const targetErpWarehouse = isShowroom ? '0014' : 'ESTOQUE_NOVAS';
            const destLabel = isShowroom
                ? '🏷️ Máquina de Show Room (Transferir p/ Local 0014 no ERP)'
                : '📦 Estoque de Máquinas Novas (Venda como Nova)';

            const releaseQty = Math.min(machine.qty_segregated, Math.max(1, parseFloat(qty_released) || machine.qty_segregated));
            const remQty = +(machine.qty_segregated - releaseQty).toFixed(2);
            const newRecoveredQty = +(machine.qty_recovered + releaseQty).toFixed(2);
            const addedRecoveredVal = +(releaseQty * machine.unit_cost_brl).toFixed(2);
            const newRecoveredVal = +(machine.recovered_value_brl + addedRecoveredVal).toFixed(2);
            const remTotalCost = +(remQty * machine.unit_cost_brl).toFixed(2);

            const newRecNewQty = +((parseFloat(machine.qty_recovered_new) || 0) + (isShowroom ? 0 : releaseQty)).toFixed(2);
            const newRecShowQty = +((parseFloat(machine.qty_recovered_showroom) || 0) + (isShowroom ? releaseQty : 0)).toFixed(2);
            const newRecNewBrl = +((parseFloat(machine.recovered_new_brl) || 0) + (isShowroom ? 0 : addedRecoveredVal)).toFixed(2);
            const newRecShowBrl = +((parseFloat(machine.recovered_showroom_brl) || 0) + (isShowroom ? addedRecoveredVal : 0)).toFixed(2);

            const now = new Date().toISOString();
            const isFullyReleased = remQty <= 0;
            const nextStage = isFullyReleased ? '4_RECOMPOSTA_ESTOQUE' : machine.stage;

            // Se houve liberações parciais mistas (ex: 1 Nova e 1 Show Room 0014), marca MISTO_NOVA_E_0014 no card consolidado
            let effectiveCardDest = release_destination;
            if (newRecNewQty > 0 && newRecShowQty > 0) {
                effectiveCardDest = 'MISTO_NOVA_E_0014';
            }

            await sRun(
                `UPDATE segregated_machines
                 SET qty_segregated = ?, qty_recovered = ?, total_cost_brl = ?, recovered_value_brl = ?,
                     qty_recovered_new = ?, qty_recovered_showroom = ?, recovered_new_brl = ?, recovered_showroom_brl = ?,
                     release_destination = ?, release_condition_notes = COALESCE(NULLIF(?, ''), release_condition_notes),
                     stage = ?, release_authorized_by = ?, release_authorized_at = ?,
                     workshop_ready_at = CASE WHEN ? = 1 THEN workshop_ready_at ELSE NULL END,
                     stage_entry_at = CASE WHEN ? = 1 THEN ? ELSE stage_entry_at END,
                     updated_at = ?
                 WHERE id = ?`,
                [
                    remQty,
                    newRecoveredQty,
                    remTotalCost,
                    newRecoveredVal,
                    newRecNewQty,
                    newRecShowQty,
                    newRecNewBrl,
                    newRecShowBrl,
                    effectiveCardDest,
                    cleanCondNotes,
                    nextStage,
                    getFriendlyUserName(req.user.username),
                    now,
                    isFullyReleased ? 1 : 0,
                    isFullyReleased ? 1 : 0,
                    now,
                    now,
                    machine.id
                ]
            );

            await sRun(
                `INSERT INTO segregated_releases (
                    machine_id, seg_code, erp_sku, machine_name,
                    qty_released, unit_cost_brl, total_value_brl,
                    destination, target_erp_warehouse, condition_notes, erp_transfer_note,
                    authorized_by, authorized_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    machine.id,
                    machine.seg_code,
                    machine.erp_sku,
                    machine.machine_name,
                    releaseQty,
                    machine.unit_cost_brl,
                    addedRecoveredVal,
                    release_destination,
                    targetErpWarehouse,
                    cleanCondNotes,
                    String(erp_transfer_note || '').trim(),
                    getFriendlyUserName(req.user.username),
                    now
                ]
            );

            if (isFullyReleased) {
                await sRun(
                    `UPDATE segregated_missing_parts
                     SET part_status = 'INSTALADA_OK', installed_by = COALESCE(installed_by, ?), installed_at = COALESCE(installed_at, ?)
                     WHERE machine_id = ?`,
                    [getFriendlyUserName(req.user.username), now, machine.id]
                );
            }

            await addSegTimeline(
                machine.id,
                req.user,
                isShowroom ? 'RELEASED_SHOWROOM_0014' : 'RELEASED_NEW_STOCK',
                `${isShowroom ? '🏷️' : '🟢'} ${releaseQty} un. LIBERADA(S) do Local 0013 por ${getFriendlyUserName(req.user.username)} ➔ Destino avaliado: ${destLabel} (Valor: R$ ${addedRecoveredVal.toLocaleString('pt-BR', { minimumFractionDigits: 2 })})${cleanCondNotes ? ` • Avaliação estética: "${cleanCondNotes}"` : ''}${remQty > 0 ? ` • Saldo restante no Local 0013: ${remQty} un.` : ''}.${erp_transfer_note ? ' Transf. ERP: ' + erp_transfer_note : ''}`
            );

            await refreshCachedSkuSegregatedMap();
            return res.json({
                success: true,
                fully_released: isFullyReleased,
                remaining_qty: remQty,
                release_destination,
                target_erp_warehouse: targetErpWarehouse
            });
        });
    }));

    // 18. Movimentação Manual de Etapa no Kanban
    router.post('/machines/:id/stage', authenticateToken, asyncSafe(async (req, res) => {
        const machine = await sGet('SELECT * FROM segregated_machines WHERE id = ?', [req.params.id]);
        if (!machine) return res.status(404).json({ error: 'Máquina não encontrada.' });

        const { target_stage } = req.body;
        const validStages = ['0_AGUARDANDO_PATRICIA', '1_DIAGNOSTICO_PECAS', '2_AGUARDANDO_CHEGADA', '3_PECA_NA_CASA_OFICINA', '4_RECOMPOSTA_ESTOQUE'];
        if (!validStages.includes(target_stage)) {
            return res.status(400).json({ error: 'Etapa inválida.' });
        }
        if (target_stage === '4_RECOMPOSTA_ESTOQUE') {
            return res.status(400).json({
                error: 'Para concluir e tirar do Local 0013, utilize o Passo B de Baixa (escolhendo obrigatoriamente entre Máquina Nova ou Show Room Local 0014).'
            });
        }

        const canAuth = await canAuthorizeSegregation(req.user);
        if ((machine.stage === '0_AGUARDANDO_PATRICIA' || target_stage === '4_RECOMPOSTA_ESTOQUE') && !canAuth) {
            return res.status(403).json({ error: 'Somente Patrícia, Márcio Floriano ou Diretoria/Admin podem autorizar entrada ou liberação final do Segregado.' });
        }

        const now = new Date().toISOString();
        if (target_stage === '3_PECA_NA_CASA_OFICINA') {
            await sRun(
                `UPDATE segregated_missing_parts SET part_status = 'NA_CASA_AGUARDANDO_MONTAGEM' WHERE machine_id = ? AND part_status IN ('FALTA_COMPRAR', 'PEDIDO_EM_ANDAMENTO')`,
                [machine.id]
            );
        }

        await sRun(
            `UPDATE segregated_machines SET stage = ?, stage_entry_at = ?, updated_at = ? WHERE id = ?`,
            [target_stage, now, now, machine.id]
        );
        await addSegTimeline(machine.id, req.user, 'STAGE_CHANGE', `➡️ Etapa alterada para: ${target_stage}.`);
        await refreshCachedSkuSegregatedMap();
        res.json({ success: true });
    }));

    // 19. Importar / Sincronizar Nova Planilha do ERP (Local 0013 - .csv ou .xlsx)
    router.post('/import-erp-sheet', authenticateToken, uploadMemory.single('file'), asyncSafe(async (req, res) => {
        if (!(await canAuthorizeSegregation(req.user))) {
            return res.status(403).json({ error: 'Somente Patrícia, Márcio Floriano ou Diretoria/Admin podem importar planilhas de sincronização do ERP.' });
        }
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ error: 'Selecione um arquivo CSV ou Excel (.xlsx) exportado do ERP.' });
        }

        const items = parseErp0013SheetBuffer(req.file.buffer, false);
        if (items.length === 0) {
            return res.status(400).json({ error: 'Nenhum item válido com saldo > 0 foi identificado na planilha.' });
        }

        const now = new Date().toISOString();
        let inserted = 0;
        let updated = 0;

        for (const it of items) {
            const existing = await sGet(
                `SELECT * FROM segregated_machines
                 WHERE erp_sku = ? AND stage NOT IN ('4_RECOMPOSTA_ESTOQUE', '5_RECUSADA_CANCELADA')
                 ORDER BY id ASC LIMIT 1`,
                [it.erp_sku]
            );
            if (!existing) {
                const segCode = await generateNextSegCode();
                const ins = await sRun(
                    `INSERT INTO segregated_machines (
                        seg_code, stage, origin_source,
                        erp_sku, machine_name, vendor_model, manufacturer, serial_number,
                        qty_initial, qty_segregated, qty_recovered,
                        unit_cost_brl, total_cost_brl, recovered_value_brl,
                        erp_warehouse, item_type, unit, shelf_address,
                        withdrawal_reason, beneficiary_client,
                        requested_by, requested_by_display, requested_at,
                        auth_status, authorized_by, authorized_by_display, authorized_at,
                        priority, notes, stage_entry_at, created_at, updated_at
                    ) VALUES (?, '1_DIAGNOSTICO_PECAS', 'IMPORTACAO_PLANILHA', ?, ?, ?, ?, '', ?, ?, 0, ?, ?, 0, ?, ?, ?, ?, 'Sincronizado via Planilha ERP (Local 0013)', '', ?, ?, ?, 'AUTORIZADO', ?, ?, ?, ?, '', ?, ?, ?)`,
                    [
                        segCode,
                        it.erp_sku,
                        it.machine_name,
                        it.vendor_model,
                        it.manufacturer,
                        it.qty,
                        it.qty,
                        it.unit_cost_brl,
                        it.total_cost_brl,
                        it.erp_warehouse,
                        it.item_type,
                        it.unit,
                        it.shelf_address,
                        req.user.username,
                        getFriendlyUserName(req.user.username),
                        now,
                        req.user.username,
                        getFriendlyUserName(req.user.username),
                        now,
                        it.total_cost_brl >= 15000 ? 'ALTA' : 'NORMAL',
                        now,
                        now,
                        now
                    ]
                );
                await addSegTimeline(ins.lastID, req.user, 'IMPORT', `📥 Novo item adicionado via sincronização de planilha ERP (${it.qty} un. • R$ ${it.total_cost_brl.toFixed(2)}).`);
                inserted++;
            } else {
                // Atualiza custo e endereço se vieram preenchidos na nova planilha, preservando peças mapeadas
                const nextUnitCost = it.unit_cost_brl > 0 ? it.unit_cost_brl : existing.unit_cost_brl;
                const nextTotalCost = +(existing.qty_segregated * nextUnitCost).toFixed(2);
                const nextAddr = it.shelf_address || existing.shelf_address;
                await sRun(
                    `UPDATE segregated_machines
                     SET unit_cost_brl = ?, total_cost_brl = ?, shelf_address = ?,
                         vendor_model = COALESCE(NULLIF(vendor_model, ''), ?),
                         manufacturer = COALESCE(NULLIF(manufacturer, ''), ?),
                         updated_at = ?
                     WHERE id = ?`,
                    [nextUnitCost, nextTotalCost, nextAddr, it.vendor_model, it.manufacturer, now, existing.id]
                );
                updated++;
            }
        }

        await refreshCachedSkuSegregatedMap();
        res.json({ success: true, inserted, updated, total_sheet_rows: items.length });
    }));

    // 20. Configurar Autorizadores Suplentes (Exclusivo Master Admin: Gilson / Admin)
    router.put('/governance', authenticateToken, asyncSafe(async (req, res) => {
        if (!isMasterAdminUser(req.user)) {
            return res.status(403).json({ error: 'Somente Gilson / Admin Master pode alterar autorizadores suplentes.' });
        }
        const { extra_authorizers = [] } = req.body;
        const clean = Array.isArray(extra_authorizers)
            ? extra_authorizers.map(x => String(x).toLowerCase().trim()).filter(Boolean)
            : [];
        await sRun(
            `INSERT OR REPLACE INTO segregated_meta (meta_key, meta_val, updated_at) VALUES ('extra_authorizers_json', ?, ?)`,
            [JSON.stringify(clean), new Date().toISOString()]
        );
        res.json({ success: true, extra_authorizers: clean });
    }));

    app.use('/api/segregated', router);
};
