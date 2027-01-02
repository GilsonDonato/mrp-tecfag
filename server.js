const express = require('express');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();
const nodemailer = require('nodemailer');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const pdfParse = require('pdf-parse');
const xlsx = require('xlsx');
require('dotenv').config();

// Cache em memória de NCM por SKU a partir de skus.csv
const skuNcmMap = {};
function initSkuNcmMap() {
    try {
        const skusPath = path.join(__dirname, 'skus.csv');
        if (fs.existsSync(skusPath)) {
            const wb = xlsx.readFile(skusPath);
            const sheet = wb.Sheets[wb.SheetNames[0]];
            const data = xlsx.utils.sheet_to_json(sheet, { header: 1 });
            for (let i = 1; i < data.length; i++) {
                const r = data[i];
                if (!r) continue;
                const code = String(r[2] || '').trim();
                const ncm = String(r[6] || '').trim();
                if (code && ncm) {
                    skuNcmMap[code] = ncm;
                }
            }
            console.log(`[SKU NCM CACHE] Mapeados ${Object.keys(skuNcmMap).length} SKUs com NCM oficial.`);
        }
    } catch (err) {
        console.warn('[SKU NCM CACHE] Aviso ao carregar skus.csv:', err.message);
    }
}
initSkuNcmMap();

function safeJsonParse(str, fallback = {}) {
    if (!str) return fallback;
    if (typeof str === 'object') return str;
    try {
        return JSON.parse(str);
    } catch (e) {
        return fallback;
    }
}

const app = express();
const PORT = process.env.PORT || 3000;

// Configuração do SQLite e diretórios de dados persistentes
const DB_DIR = process.env.DATABASE_PATH ? path.dirname(process.env.DATABASE_PATH) : path.join(__dirname, 'data');
if (!fs.existsSync(DB_DIR)) {
    try { fs.mkdirSync(DB_DIR, { recursive: true }); } catch (e) {}
}
const dbPath = process.env.DATABASE_PATH || path.join(DB_DIR, 'tecfag_mrp.db');
const BACKUPS_DIR = path.join(DB_DIR, 'backups');

// Garantir que a pasta de uploads utilize o disco persistente quando em produção (ex: Render /data/uploads)
const UPLOADS_DIR = process.env.UPLOADS_PATH || (process.env.DATABASE_PATH ? path.join(DB_DIR, 'uploads') : path.join(__dirname, 'uploads'));
if (!fs.existsSync(UPLOADS_DIR)) {
    try { fs.mkdirSync(UPLOADS_DIR, { recursive: true }); } catch (e) {}
}

// Resolução inteligente de caminho absoluto para arquivos de upload (busca em disco persistente e legado)
function getAbsoluteUploadPath(relOrAbsPath) {
    if (!relOrAbsPath) return null;
    if (path.isAbsolute(relOrAbsPath) && fs.existsSync(relOrAbsPath)) {
        return relOrAbsPath;
    }
    const clean = String(relOrAbsPath).replace(/^\/?(uploads\/)?/, '');
    const candidateDirs = [
        UPLOADS_DIR,
        process.env.DATABASE_PATH ? path.join(DB_DIR, 'uploads') : null,
        path.join(__dirname, 'uploads'),
        path.join(__dirname, String(relOrAbsPath).startsWith('/') ? String(relOrAbsPath).slice(1) : String(relOrAbsPath))
    ].filter(Boolean);

    for (const dir of candidateDirs) {
        const full = path.join(dir, clean);
        if (fs.existsSync(full)) return full;
    }
    return path.join(UPLOADS_DIR, clean);
}

function getDirectorySize(dirPath) {
    let size = 0;
    try {
        if (!fs.existsSync(dirPath)) return 0;
        const files = fs.readdirSync(dirPath);
        for (let i = 0; i < files.length; i++) {
            const filePath = path.join(dirPath, files[i]);
            const stats = fs.statSync(filePath);
            if (stats.isDirectory()) {
                size += getDirectorySize(filePath);
            } else {
                size += stats.size;
            }
        }
    } catch (e) {
        console.error('Erro ao calcular tamanho do diretório:', e.message);
    }
    return size;
}

// Rotina de Backup Diário com Compressão GZIP e Rotação Estrita (Máximo 3 backups)
function runDailyBackup() {
    try {
        if (!fs.existsSync(BACKUPS_DIR)) {
            fs.mkdirSync(BACKUPS_DIR, { recursive: true });
        }

        const dateStr = new Date().toISOString().split('T')[0];
        const backupGzPath = path.join(BACKUPS_DIR, `tecfag_mrp_backup_${dateStr}.db.gz`);

        if (fs.existsSync(dbPath)) {
            // Ler banco atual e comprimir com GZIP (reduz de ~17MB para ~5MB)
            const dbBuffer = fs.readFileSync(dbPath);
            const compressed = zlib.gzipSync(dbBuffer);
            fs.writeFileSync(backupGzPath, compressed);
            console.log(`[BACKUP GZIP] Cópia compactada gerada com sucesso em: ${backupGzPath} (${(compressed.length / (1024 * 1024)).toFixed(2)} MB)`);
        }

        // Rotação: manter no máximo os 2 backups mais recentes (.db ou .db.gz) e deletar excedentes
        const files = fs.readdirSync(BACKUPS_DIR);
        const backupFiles = files
            .filter(f => f.startsWith('tecfag_mrp_backup_'))
            .map(f => ({ name: f, path: path.join(BACKUPS_DIR, f), time: fs.statSync(path.join(BACKUPS_DIR, f)).mtime }));

        backupFiles.sort((a, b) => a.time - b.time);

        if (backupFiles.length > 2) {
            const filesToDelete = backupFiles.slice(0, backupFiles.length - 2);
            filesToDelete.forEach(f => {
                try {
                    fs.unlinkSync(f.path);
                    console.log(`[BACKUP ROTATION] Backup antigo removido para economizar disco: ${f.name}`);
                } catch(e) {}
            });
        }
    } catch (err) {
        console.error('[BACKUP] Erro na rotina de backup compactado:', err.message);
    }
}

const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Erro ao conectar ao banco SQLite:', err.message);
    } else {
        console.log('Conectado com sucesso ao banco SQLite em:', dbPath);
        initializeDatabase();
        runDailyBackup();
        setInterval(runDailyBackup, 24 * 60 * 60 * 1000);
    }
});

// Inicialização das Tabelas do Banco de Dados
function initializeDatabase() {
    db.serialize(() => {
        // Tabela de Projetos
        db.run(`CREATE TABLE IF NOT EXISTS projects (
            code TEXT PRIMARY KEY,
            client TEXT NOT NULL,
            contact TEXT,
            pm TEXT NOT NULL,
            diagnostico TEXT,
            sku TEXT NOT NULL,
            tech TEXT,
            serial TEXT DEFAULT '-',
            route TEXT DEFAULT '-',
            fase INTEGER DEFAULT 1,
            checklist TEXT, -- Salvo como String JSON
            prazos TEXT,    -- Salvo como String JSON
            faseEntryDate TEXT,
            lastUpdate TEXT,
            motivoPerda TEXT,
            machines TEXT,   -- Salvo como String JSON
            website TEXT,
            equipment_origin TEXT DEFAULT 'Importação',
            handover_signed INTEGER DEFAULT 0,
            validation_status TEXT DEFAULT 'EM_HOMOLOGACAO',
            project_name TEXT
        )`);

        // Executar migração de colunas para bancos existentes
        db.run("ALTER TABLE projects ADD COLUMN machines TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN cnpj TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN contact_phone TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN contact_email TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN cnae_codigo TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN cnae_descricao TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN receita_data TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN website TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN equipment_origin TEXT DEFAULT 'Importação'", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN handover_signed INTEGER DEFAULT 0", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN crm_value REAL DEFAULT 0.0", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN crm_source TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN crm_lost_reason TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN crm_task_title TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN crm_task_date TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN crm_last_comment_user TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN crm_last_interaction_date TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN setup_specs TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN spare_parts_recommendations TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN validation_status TEXT DEFAULT 'EM_HOMOLOGACAO'", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN project_name TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN waiting_vendor INTEGER DEFAULT 0", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN waiting_vendor_since TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN waiting_vendor_reason TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN paused_sla_seconds INTEGER DEFAULT 0", (err) => {});

        // Colunas de Importação & Comex no Card Único de Projetos
        db.run("ALTER TABLE projects ADD COLUMN import_supplier TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_invoice_number TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_invoice_date TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_currency TEXT DEFAULT 'USD'", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_total_fob_value REAL DEFAULT 0.0", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_stage TEXT DEFAULT 'PO_EMITIDA'", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_fabrication_start_date TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_fabrication_end_date TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_container_id TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_vessel_name TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_bl_number TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_bl_date TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_etd_date TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_eta_port_date TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_eta_warehouse_date TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_actual_arrival_date TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_customs_regime TEXT DEFAULT 'IMPORTACAO_DIRETA'", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_dta_number TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_eadi_entry_date TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_eadi_da_number TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_notes TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_items TEXT", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_cbm REAL DEFAULT 0.0", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_gross_weight REAL DEFAULT 0.0", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_net_weight REAL DEFAULT 0.0", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_packages_count INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE projects ADD COLUMN import_packages_type TEXT DEFAULT 'Wooden Cases'", () => {});
db.run("ALTER TABLE projects ADD COLUMN is_archived INTEGER DEFAULT 0", () => {});
db.run("ALTER TABLE projects ADD COLUMN archived_at TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN delivery_invoice TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN delivery_date TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN danfe_number TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN danfe_date TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN danfe_value REAL DEFAULT 0.0", () => {});
db.run("ALTER TABLE projects ADD COLUMN danfe_access_key TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN danfe_items TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN commercial_proposal_data TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN commercial_alignment_summary TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN pending_issue TEXT DEFAULT 'NENHUMA'", () => {});
db.run("ALTER TABLE projects ADD COLUMN pending_issue_desc TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN pending_issue_since TEXT", () => {});
db.run("ALTER TABLE projects ADD COLUMN sellers_json TEXT", () => {});
db.run("UPDATE projects SET import_stage = NULL WHERE (fase IS NULL OR fase <= 2) AND (checklist NOT LIKE '%\"contrato\":true%')", () => {});

        // Limpeza automática de comentários órfãos de projetos excluídos
        db.run("DELETE FROM comments WHERE projectCode NOT IN (SELECT code FROM projects)", () => {});

        // Tabela de Comentários / Discussão (Timeline do Card)
        db.run(`CREATE TABLE IF NOT EXISTS comments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            projectCode TEXT NOT NULL,
            user TEXT NOT NULL,
            message TEXT NOT NULL,
            dateAdded TEXT NOT NULL
        )`, (err) => {
            if (!err) {
                // Remover dúvidas automáticas antigas da IA do banco de dados
                db.run("DELETE FROM comments WHERE user = 'Sistema Tecfag (IA)'");
                db.run("UPDATE projects SET crm_last_comment_user = NULL WHERE crm_last_comment_user = 'Sistema Tecfag (IA)'");
            }
        });

        db.run("ALTER TABLE comments ADD COLUMN attachmentPath TEXT", (err) => {});
        db.run("ALTER TABLE comments ADD COLUMN attachmentName TEXT", (err) => {});

        // Sanitizar SKUs gigantes herdados indevidamente em stock_order_items
        db.run(`
            UPDATE stock_order_items 
            SET sku = CASE 
                WHEN description LIKE '%conveyor%' OR description LIKE '%esteira%' THEN 'CONVEYOR'
                WHEN description LIKE '%labeling%' OR description LIKE '%rotuladora%' THEN 'ROTULADORA'
                WHEN description LIKE '%capping%' OR description LIKE '%rosqueadora%' THEN 'ROSQUEADORA'
                WHEN description LIKE '%sealer%' OR description LIKE '%seladora%' THEN 'SELADORA'
                WHEN description LIKE '%cartoning%' OR description LIKE '%encartuchadora%' THEN 'ENCARTUCHADORA'
                ELSE SUBSTR(sku, 1, 25)
            END
            WHERE LENGTH(sku) > 40
        `, () => {});

        // Tabela de Logs de Auditoria
        db.run(`CREATE TABLE IF NOT EXISTS logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            color TEXT NOT NULL,
            text TEXT NOT NULL
        )`);

        // Tabela de Auditoria por Card
        db.run(`CREATE TABLE IF NOT EXISTS project_audit_trail (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            projectCode TEXT NOT NULL,
            user TEXT NOT NULL,
            timestamp TEXT NOT NULL,
            action TEXT NOT NULL
        )`);

        // Tabela de Anexos
        db.run(`CREATE TABLE IF NOT EXISTS attachments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            projectCode TEXT NOT NULL,
            phase TEXT NOT NULL,
            fileName TEXT NOT NULL,
            fileType TEXT NOT NULL,
            filePath TEXT NOT NULL,
            dateAdded TEXT NOT NULL,
            FOREIGN KEY(projectCode) REFERENCES projects(code) ON DELETE CASCADE
        )`);

        // Tabela de Backup Redundante de Anexos para Autocura (Self-Healing)
        db.run(`CREATE TABLE IF NOT EXISTS attachment_backups (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            filename TEXT UNIQUE NOT NULL,
            original_name TEXT,
            mime_type TEXT,
            file_data TEXT, -- Conteúdo comprimido em Base64
            size_bytes INTEGER,
            created_at TEXT NOT NULL
        )`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_attachment_backups_filename ON attachment_backups(filename)`);

        // Tabela de Usuários
        db.run(`CREATE TABLE IF NOT EXISTS users (
            username TEXT PRIMARY KEY,
            password_hash TEXT NOT NULL,
            salt TEXT NOT NULL,
            role TEXT NOT NULL
        )`);

        db.run("ALTER TABLE users ADD COLUMN phone TEXT", (err) => {});
        db.run("ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0", (err) => {});
        db.run("ALTER TABLE users ADD COLUMN email TEXT", (err) => {});

        // Tabela de Sessões
        db.run(`CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            FOREIGN KEY(username) REFERENCES users(username) ON DELETE CASCADE
         )`);

        // Tabela de Histórico de Mudança de Fase para Lead Time
        db.run(`CREATE TABLE IF NOT EXISTS project_phase_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            projectCode TEXT NOT NULL,
            fase INTEGER NOT NULL,
            entryDate TEXT NOT NULL,
            exitDate TEXT,
            durationDays REAL
        )`);

        // Tabela de Recursos de Fornecedores (Catálogos e Cotações)
        db.run(`CREATE TABLE IF NOT EXISTS supplier_resources (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            supplier_name TEXT NOT NULL,
            machine_category TEXT NOT NULL,
            title TEXT NOT NULL,
            url TEXT NOT NULL,
            notes TEXT,
            extracted_text TEXT,
            created_by TEXT,
            created_at TEXT NOT NULL
        )`);

        // Tabela de Configurações / Migrações do Sistema
        db.run(`CREATE TABLE IF NOT EXISTS system_migrations (
            name TEXT PRIMARY KEY,
            applied_at TEXT NOT NULL
        )`, (err) => {
            if (!err) {
                db.get("SELECT name FROM system_migrations WHERE name = 'split_phase1_v1'", async (err, row) => {
                    if (!err && !row) {
                        console.log('[MIGRATION] Aplicando migração da divisão da Fase 1 para Fase 1 (Engenharia) e Fase 2 (Comercial)...');
                        try {
                            // 1. Shift Fases 6 -> 7, 5 -> 6, 4 -> 5, 3 -> 4, 2 -> 3
                            await dbRun("UPDATE projects SET fase = 7 WHERE fase = 6");
                            await dbRun("UPDATE projects SET fase = 6 WHERE fase = 5");
                            await dbRun("UPDATE projects SET fase = 5 WHERE fase = 4");
                            await dbRun("UPDATE projects SET fase = 4 WHERE fase = 3");
                            await dbRun("UPDATE projects SET fase = 3 WHERE fase = 2");
                            
                            // 2. Atualizar histórico de fases
                            await dbRun("UPDATE project_phase_history SET fase = 7 WHERE fase = 6");
                            await dbRun("UPDATE project_phase_history SET fase = 6 WHERE fase = 5");
                            await dbRun("UPDATE project_phase_history SET fase = 5 WHERE fase = 4");
                            await dbRun("UPDATE project_phase_history SET fase = 4 WHERE fase = 3");
                            await dbRun("UPDATE project_phase_history SET fase = 3 WHERE fase = 2");

                            // 3. Atualizar projetos da Fase 1 que já passaram da Engenharia
                            const f1Projects = await dbAll("SELECT code, checklist FROM projects WHERE fase = 1");
                            for (const p of f1Projects) {
                                let chk = {};
                                try { chk = p.checklist ? JSON.parse(p.checklist) : {}; } catch(e) {}
                                if (chk.customizacao && (chk.aprovacao || chk.contrato)) {
                                    await dbRun("UPDATE projects SET fase = 2 WHERE code = ?", [p.code]);
                                    await dbRun("INSERT INTO project_phase_history (projectCode, fase, entryDate) VALUES (?, 2, ?)", [p.code, new Date().toISOString()]);
                                }
                            }

                            // 4. Atualizar prazos limites nos projetos existentes
                            const allPrjs = await dbAll("SELECT code, prazos FROM projects");
                            for (const p of allPrjs) {
                                let pz = {};
                                try { pz = p.prazos ? JSON.parse(p.prazos) : {}; } catch(e) {}
                                const newPz = {
                                    fase1: pz.fase1 !== undefined ? (pz.fase1 === 7 ? 3 : pz.fase1) : 3,
                                    fase2: pz.fase2 !== undefined ? (pz.fase2 === 51 ? 5 : pz.fase2) : 5,
                                    fase3: pz.fase3 !== undefined ? pz.fase3 : (pz.fase2 || 51),
                                    fase4: pz.fase4 !== undefined ? pz.fase4 : (pz.fase3 || 59),
                                    fase5: pz.fase5 !== undefined ? pz.fase5 : (pz.fase4 || 15)
                                };
                                await dbRun("UPDATE projects SET prazos = ? WHERE code = ?", [JSON.stringify(newPz), p.code]);
                            }

                            await dbRun("INSERT INTO system_migrations (name, applied_at) VALUES ('split_phase1_v1', ?)", [new Date().toISOString()]);
                            console.log('[MIGRATION] Migração da Fase 1 e renumeração de fases concluída com sucesso!');
                        } catch(migErr) {
                            console.error('[MIGRATION ERROR]', migErr.message);
                        }
                    }
                });

                db.get("SELECT name FROM system_migrations WHERE name = 'expand_8_phases_v1'", async (err, row) => {
                    if (!err && !row) {
                        console.log('[MIGRATION] Aplicando migração para 8 Fases e nova matriz de SLAs (Proforma, Câmbio, Compras 55d, Transporte 55d, Oficina 10d)...');
                        try {
                            // 1. Shift Fases: 7 -> 8, 6 -> 7, 5 -> 6, 4 -> 5, 3 -> 4
                            await dbRun("UPDATE projects SET fase = 8 WHERE fase = 7");
                            await dbRun("UPDATE projects SET fase = 7 WHERE fase = 6");
                            await dbRun("UPDATE projects SET fase = 6 WHERE fase = 5");
                            await dbRun("UPDATE projects SET fase = 5 WHERE fase = 4");
                            await dbRun("UPDATE projects SET fase = 4 WHERE fase = 3");
                            
                            // 2. Atualizar histórico de fases
                            await dbRun("UPDATE project_phase_history SET fase = 8 WHERE fase = 7");
                            await dbRun("UPDATE project_phase_history SET fase = 7 WHERE fase = 6");
                            await dbRun("UPDATE project_phase_history SET fase = 6 WHERE fase = 5");
                            await dbRun("UPDATE project_phase_history SET fase = 5 WHERE fase = 4");
                            await dbRun("UPDATE project_phase_history SET fase = 4 WHERE fase = 3");

                            // 3. Atualizar prazos limites nos projetos existentes
                            const allPrjs = await dbAll("SELECT code, prazos FROM projects");
                            for (const p of allPrjs) {
                                let pz = {};
                                try { pz = p.prazos ? JSON.parse(p.prazos) : {}; } catch(e) {}
                                const newPz = {
                                    fase1: 3,
                                    fase2: 5,
                                    fase3: 5,
                                    fase4: 55,
                                    fase5: 55,
                                    fase6: 10
                                };
                                await dbRun("UPDATE projects SET prazos = ? WHERE code = ?", [JSON.stringify(newPz), p.code]);
                            }

                            await dbRun("INSERT INTO system_migrations (name, applied_at) VALUES ('expand_8_phases_v1', ?)", [new Date().toISOString()]);
                            console.log('[MIGRATION] Migração para 8 Fases e nova matriz de prazos concluída com sucesso!');
                        } catch(migErr) {
                            console.error('[MIGRATION ERROR]', migErr.message);
                        }
                    }
                });

                db.get("SELECT name FROM system_migrations WHERE name = 'align_project_phases_v2'", async (err, row) => {
                    if (!err && !row) {
                        console.log('[MIGRATION] Sincronizando fases dos projetos com base no avanço do checklist...');
                        try {
                            const allPrjs = await dbAll("SELECT code, fase, checklist, equipment_origin FROM projects WHERE fase != 8");
                            for (const p of allPrjs) {
                                const newFase = calculateProjectPhase(p);
                                if (newFase !== parseInt(p.fase)) {
                                    await dbRun("UPDATE projects SET fase = ? WHERE code = ?", [newFase, p.code]);
                                    await dbRun("INSERT INTO project_phase_history (projectCode, fase, entryDate) VALUES (?, ?, ?)", [p.code, newFase, new Date().toISOString()]);
                                    console.log(`[MIGRATION] Projeto ${p.code} atualizado: Fase ${p.fase} -> Fase ${newFase}`);
                                }
                            }
                            await dbRun("INSERT INTO system_migrations (name, applied_at) VALUES ('align_project_phases_v2', ?)", [new Date().toISOString()]);
                            console.log('[MIGRATION] Sincronização de fases de projetos concluída com sucesso!');
                        } catch(migErr) {
                            console.error('[MIGRATION ERROR]', migErr.message);
                        }
                    }
                });
            }
        });

        // Migração de colunas para vínculo entre Importação e Projetos
        db.run("ALTER TABLE stock_orders ADD COLUMN project_code TEXT", () => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN client_name TEXT", () => {});

        // Migração para adicionar extração de texto em instalações existentes
        db.run("ALTER TABLE supplier_resources ADD COLUMN extracted_text TEXT", (err) => {
            if (err && !err.message.includes("duplicate column name")) {
                console.log("[MIGRATE] Coluna extracted_text já existente ou erro:", err.message);
            } else if (!err) {
                console.log("[MIGRATE] Coluna extracted_text adicionada com sucesso.");
            }
        });

        // Seed de usuários padrão
        seedDefaultUsers();

        // Tabela de Templates de Segmento
        db.run(`CREATE TABLE IF NOT EXISTS segment_templates (
            segment TEXT PRIMARY KEY,
            template TEXT NOT NULL
        )`, (err) => {
            if (!err) {
                seedSegmentTemplates();
            }
        });

        // Tabela de Clientes ERP
        db.run(`CREATE TABLE IF NOT EXISTS erp_clients (
            codigo TEXT,
            razao TEXT,
            fantasia TEXT,
            cnpj TEXT PRIMARY KEY,
            cidade TEXT,
            uf TEXT,
            telefone TEXT,
            representante TEXT,
            email TEXT,
            segmento TEXT,
            data_cadastro TEXT,
            dt_bloqueio TEXT,
            tipo_bloqueio TEXT
        )`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_erp_clients_razao ON erp_clients(razao)`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_erp_clients_cnpj ON erp_clients(cnpj)`);

        // ==========================================
        // TABELAS DO MÓDULO DE SUPPLY CHAIN & REPOSIÇÃO DE ESTOQUE
        // ==========================================

        // 1. Tabela de Fornecedores Internacionais
        db.run(`CREATE TABLE IF NOT EXISTS stock_suppliers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            country TEXT DEFAULT 'China',
            currency TEXT DEFAULT 'USD',
            lead_time_fabrication_days INTEGER DEFAULT 40,
            lead_time_sea_days INTEGER DEFAULT 35,
            lead_time_port_days INTEGER DEFAULT 15,
            lead_time_warehouse_days INTEGER DEFAULT 3,
            payment_terms_type TEXT DEFAULT '120_DAYS_BL',
            payment_terms_desc TEXT,
            project_payment_terms_type TEXT,
            project_payment_terms_desc TEXT,
            contact_person TEXT,
            contact_email TEXT,
            contact_phone TEXT,
            notes TEXT,
            created_at TEXT NOT NULL
        )`, (err) => {
            if (!err) {
                db.run("ALTER TABLE stock_suppliers ADD COLUMN project_payment_terms_type TEXT", () => {
                    db.run("ALTER TABLE stock_suppliers ADD COLUMN project_payment_terms_desc TEXT", () => {
                        seedDefaultStockSuppliers();
                    });
                });
            }
        });

        // 2. Tabela de Ordens de Compra & Containers de Importação
        db.run(`CREATE TABLE IF NOT EXISTS stock_orders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            po_number TEXT NOT NULL UNIQUE,
            supplier_id INTEGER,
            supplier_name TEXT NOT NULL,
            invoice_number TEXT,
            invoice_date TEXT,
            currency TEXT DEFAULT 'USD',
            total_fob_value REAL DEFAULT 0.0,
            stage TEXT DEFAULT 'PO_EMITIDA',
            fabrication_start_date TEXT,
            fabrication_end_date TEXT,
            container_id TEXT,
            vessel_name TEXT,
            bl_number TEXT,
            bl_date TEXT,
            origin_port TEXT DEFAULT 'Ningbo, China',
            destination_port TEXT DEFAULT 'Santos (SP)',
            etd_date TEXT,
            eta_port_date TEXT,
            eta_warehouse_date TEXT,
            actual_arrival_date TEXT,
            payment_terms_type TEXT,
            payment_terms_desc TEXT,
            invoice_file_path TEXT,
            packing_list_file_path TEXT,
            bl_file_path TEXT,
            notes TEXT,
            is_rollover_order INTEGER DEFAULT 0,
            created_by TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(supplier_id) REFERENCES stock_suppliers(id) ON DELETE SET NULL
        )`);

        // 3. Tabela de Máquinas e Itens da Ordem / Container
        db.run(`CREATE TABLE IF NOT EXISTS stock_order_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id INTEGER NOT NULL,
            sku TEXT NOT NULL,
            description TEXT,
            qty_ordered INTEGER NOT NULL DEFAULT 1,
            qty_shipped INTEGER NOT NULL DEFAULT 0,
            qty_backorder INTEGER NOT NULL DEFAULT 0,
            unit_price_fob REAL DEFAULT 0.0,
            total_price_fob REAL DEFAULT 0.0,
            status TEXT DEFAULT 'ORDERED',
            backorder_order_id INTEGER,
            origin_order_id INTEGER,
            notes TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY(order_id) REFERENCES stock_orders(id) ON DELETE CASCADE
        )`);

        // 4. Tabela de Parcelas e Fluxo Cambial
        db.run(`CREATE TABLE IF NOT EXISTS stock_order_payments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id INTEGER NOT NULL,
            installment_number INTEGER NOT NULL,
            description TEXT NOT NULL,
            percentage REAL NOT NULL,
            amount_currency REAL NOT NULL,
            currency TEXT DEFAULT 'USD',
            due_date TEXT NOT NULL,
            status TEXT DEFAULT 'PENDING',
            payment_date TEXT,
            swift_file_path TEXT,
            exchange_rate_brl REAL,
            amount_brl REAL,
            notes TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY(order_id) REFERENCES stock_orders(id) ON DELETE CASCADE
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_stock_orders_stage ON stock_orders(stage)`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_stock_orders_po ON stock_orders(po_number)`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_stock_items_sku ON stock_order_items(sku)`);
        db.run("ALTER TABLE stock_order_items ADD COLUMN ncm TEXT", () => {});
        db.run(`CREATE INDEX IF NOT EXISTS idx_stock_payments_due ON stock_order_payments(due_date)`);

        // 5. Tabelas de Gestão de Porto Seco (EADI Bauru) e Nacionalização Fracionada
        db.run(`CREATE TABLE IF NOT EXISTS stock_eadi_clearances (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id INTEGER NOT NULL,
            di_number TEXT NOT NULL,
            di_date TEXT NOT NULL,
            exchange_rate REAL DEFAULT 1.0,
            total_tax_paid REAL DEFAULT 0.0,
            tax_ii REAL DEFAULT 0.0,
            tax_ipi REAL DEFAULT 0.0,
            tax_pis_cofins REAL DEFAULT 0.0,
            tax_icms REAL DEFAULT 0.0,
            storage_cost_paid REAL DEFAULT 0.0,
            other_costs REAL DEFAULT 0.0,
            nfe_number TEXT,
            destination_type TEXT DEFAULT 'DOCA_TECFAG',
            destination_project_id INTEGER,
            notes TEXT,
            created_by TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY(order_id) REFERENCES stock_orders(id) ON DELETE CASCADE
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS stock_eadi_clearance_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            clearance_id INTEGER NOT NULL,
            order_item_id INTEGER NOT NULL,
            sku TEXT NOT NULL,
            qty_cleared INTEGER NOT NULL DEFAULT 1,
            unit_price_fob REAL DEFAULT 0.0,
            total_price_fob REAL DEFAULT 0.0,
            FOREIGN KEY(clearance_id) REFERENCES stock_eadi_clearances(id) ON DELETE CASCADE,
            FOREIGN KEY(order_item_id) REFERENCES stock_order_items(id)
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_stock_eadi_clearances_order ON stock_eadi_clearances(order_id)`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_stock_eadi_clearance_items_sku ON stock_eadi_clearance_items(sku)`);

        // Tabela de Comunicações & Copilot dos Projetos
        db.run(`CREATE TABLE IF NOT EXISTS project_communications (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_code TEXT NOT NULL,
            type TEXT NOT NULL,
            role TEXT,
            sender TEXT,
            recipient TEXT,
            subject TEXT,
            message TEXT NOT NULL,
            metadata TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_prj_comm_code ON project_communications(project_code)`);

        // Tabela de NF-es / DANFEs de Entrada Vinculadas (Multi-DANFE / Múltiplas Adições de Importação)
        db.run(`CREATE TABLE IF NOT EXISTS stock_order_nfes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id INTEGER NOT NULL,
            nfe_number TEXT NOT NULL,
            nfe_series TEXT,
            nfe_date TEXT,
            nfe_access_key TEXT,
            di_number TEXT,
            addition_number TEXT,
            total_value REAL DEFAULT 0.0,
            file_path TEXT,
            file_name TEXT,
            items_json TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY(order_id) REFERENCES stock_orders(id) ON DELETE CASCADE
        )`);

        // Migrações seguras de colunas para EADI
        db.run("ALTER TABLE stock_orders ADD COLUMN customs_regime TEXT DEFAULT 'DIRETO_SANTOS'", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN dta_number TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN eadi_entry_date TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN eadi_da_number TEXT", (err) => {});
        // Migrações seguras para Modal Courier (FedEx / DHL)
        db.run("ALTER TABLE stock_orders ADD COLUMN transport_mode TEXT DEFAULT 'MARITIMO'", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN courier_service TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN tracking_number TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN import_transport_mode TEXT DEFAULT 'MARITIMO'", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN import_courier_service TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN import_tracking_number TEXT", (err) => {});
    db.run("UPDATE projects SET fase = 3 WHERE code IN (SELECT project_code FROM stock_orders WHERE project_code IS NOT NULL AND stage NOT IN ('DOCA_GALPAO', 'DOCA_TECFAG')) AND fase < 3", () => {});
        db.run("ALTER TABLE stock_order_items ADD COLUMN qty_eadi_admitted INTEGER DEFAULT 0", (err) => {});
        db.run("ALTER TABLE stock_order_items ADD COLUMN ncm TEXT", (err) => {});
        db.run("ALTER TABLE stock_eadi_clearances ADD COLUMN di_file_path TEXT", (err) => {});

        // Migrações seguras para Trava Fiscal de Doca (NF-e & De-Para de SKUs)
        db.run("ALTER TABLE stock_orders ADD COLUMN nfe_number TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN nfe_date TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN nfe_access_key TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN nfe_file_path TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN di_number TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN di_date TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN di_file_path TEXT", (err) => {});
        db.run("ALTER TABLE stock_order_items ADD COLUMN tecfag_sku TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN stage_entry_date TEXT", (err) => {});
        db.run("ALTER TABLE projects ADD COLUMN import_stage_entry_date TEXT", (err) => {});
        db.run("ALTER TABLE stock_order_items ADD COLUMN is_project_item INTEGER DEFAULT 1", (err) => {});
        db.run("ALTER TABLE stock_order_items ADD COLUMN project_code TEXT", (err) => {});
        db.run("ALTER TABLE stock_order_items ADD COLUMN client_name TEXT", (err) => {});
        db.run("ALTER TABLE stock_orders ADD COLUMN is_sub_order INTEGER DEFAULT 0", (err) => {});
        db.run("UPDATE stock_orders SET stage_entry_date = COALESCE(invoice_date, created_at) WHERE stage_entry_date IS NULL", () => {});
        db.run(`UPDATE stock_order_items 
            SET project_code = (SELECT project_code FROM stock_orders WHERE stock_orders.id = stock_order_items.order_id),
                client_name = (SELECT client_name FROM stock_orders WHERE stock_orders.id = stock_order_items.order_id)
            WHERE project_code IS NULL 
              AND order_id IN (SELECT id FROM stock_orders WHERE project_code IS NOT NULL)`, () => {});

        db.run(`CREATE TABLE IF NOT EXISTS supplier_sku_mappings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            supplier_id INTEGER,
            supplier_name TEXT,
            supplier_sku TEXT NOT NULL,
            tecfag_sku TEXT NOT NULL,
            description TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(supplier_sku, tecfag_sku)
        )`, (err) => {});

        // Executar importação e limpeza segura de cards ressuscitados indevidamente
        setTimeout(importClientsCsvIfEmpty, 800);
        setTimeout(cleanupErroneousRecreatedOrders, 1200);
        setTimeout(syncImportProjectsToStockOrders, 2500);
    });
}

// Limpeza segura e reversão de cards reabertos indevidamente por rotina de auto-cura ampla (executada apenas 1 vez via system_migrations)
async function cleanupErroneousRecreatedOrders() {
    try {
        const alreadyMigrated = await dbGet("SELECT name FROM system_migrations WHERE name = 'legacy_cleanup_orders_v1'");
        if (alreadyMigrated) {
            return;
        }

        console.log('[CLEANUP] Executando verificação única de migração legada (legacy_cleanup_orders_v1)...');

        const poNumbers = [
            'PO-PRJ002', 'PO-PRJ008', 'PO-PRJ023', 'PO-PRJ025', 'PO-PRJ26', 'PO-PRJ026',
            'PO-PRJ027', 'PO-PRJ028', 'PO-PRJ032', 'PO-PRJ033', 'PO-PRJ36', 'PO-PRJ036',
            'PO-PRJ037', 'PO-PRJ038', 'PO-PRJ043', 'PO-PRJ051', 'PO-PRJ055',
            'PO-PRJ067', 'PO-PRJ070', 'PO-PRJ71', 'PO-PRJ071', 'PO-PRJ069'
        ];

        for (const po of poNumbers) {
            await dbRun('DELETE FROM stock_order_items WHERE order_id IN (SELECT id FROM stock_orders WHERE po_number = ?)', [po]);
            await dbRun('DELETE FROM stock_orders WHERE po_number = ?', [po]);
        }

        // Projetos cancelados anteriormente: garantir fase 8 e motivoPerda
        const cancelledProjects = [
            'PRJTEC000000002', 'PRJTEC000000023', 'PRJTEC000000025', 'PRJTEC000000026',
            'PRJTEC000000027', 'PRJTEC000000028', 'PRJTEC000000032', 'PRJTEC000000033',
            'PRJTEC000000036', 'PRJTEC000000037', 'PRJTEC000000038', 'PRJTEC000000043',
            'PRJTEC000000067', 'PRJTEC000000069', 'PRJTEC000000070', 'PRJTEC000000071'
        ];
        for (const code of cancelledProjects) {
            const p = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
            if (p && p.fase !== 8) {
                let chk = {};
                try { chk = p.checklist ? JSON.parse(p.checklist) : {}; } catch(e){}
                chk.import_order_deleted = true;
                chk.import_order_unlinked = true;
                await dbRun(`
                    UPDATE projects SET 
                        fase = 8, 
                        motivoPerda = COALESCE(motivoPerda, 'Cancelado'), 
                        import_stage = NULL, 
                        checklist = ?,
                        lastUpdate = ?
                    WHERE code = ?
                `, [JSON.stringify(chk), new Date().toISOString(), code]);
            }
        }

        // Projetos finalizados/entregues anteriormente: garantir fase 8 sem import_stage
        const finalizedProjects = ['PRJTEC000000008', 'PRJTEC000000051', 'PRJTEC000000055'];
        for (const code of finalizedProjects) {
            const p = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
            if (p && p.fase !== 8) {
                let chk = {};
                try { chk = p.checklist ? JSON.parse(p.checklist) : {}; } catch(e){}
                chk.import_order_deleted = true;
                chk.import_order_unlinked = true;
                await dbRun(`
                    UPDATE projects SET 
                        fase = 8, 
                        import_stage = NULL, 
                        checklist = ?,
                        lastUpdate = ?
                    WHERE code = ?
                `, [JSON.stringify(chk), new Date().toISOString(), code]);
            }
        }

        // PRJTEC000000057 (IbaMed): NUNCA sobrescrever a fase atual; se os checkboxes já indicarem fase mais avançada que 2, restaurar a fase canônica real
        const prj57 = await dbGet("SELECT * FROM projects WHERE code = 'PRJTEC000000057'");
        if (prj57) {
            const activeOrd57 = await dbGet("SELECT id, stage FROM stock_orders WHERE project_code = 'PRJTEC000000057' OR po_number LIKE 'PO-PRJ057%' OR po_number LIKE 'PO-PRJ57%'");
            let chk57 = safeJsonParse(prj57.checklist, {});
            if (activeOrd57) {
                delete chk57.import_order_deleted;
                delete chk57.import_order_unlinked;
            }
            const canonFase57 = computeCanonicalProjectPhase({ ...prj57, checklist: chk57 });
            if (canonFase57 !== prj57.fase || activeOrd57) {
                await dbRun(
                    'UPDATE projects SET fase = ?, import_stage = COALESCE(?, import_stage), checklist = ? WHERE code = ?',
                    [canonFase57, activeOrd57 ? activeOrd57.stage : null, JSON.stringify(chk57), 'PRJTEC000000057']
                );
            }
        }

        // PO-PRJ066 (TRUE BRANDS): só preencher dados da SW20261116 caso ainda não esteja configurada
        const order66 = await dbGet("SELECT * FROM stock_orders WHERE po_number = 'PO-PRJ066'");
        if (order66 && order66.invoice_number !== 'SW20261116') {
            await dbRun(`UPDATE stock_orders SET
                supplier_id = 9,
                supplier_name = 'Guangdong Shengwei Machinery Technology Co., Ltd.',
                invoice_number = 'SW20261116',
                invoice_date = '2026-11-16',
                currency = 'USD',
                total_fob_value = 10200.00,
                payment_terms_desc = '30% (USD3060.00) as deposit and 70% balance (USD7140.00) before delivery.'
            WHERE id = ?`, [order66.id]);

            const existing66Items = await dbAll('SELECT id, sku FROM stock_order_items WHERE order_id = ?', [order66.id]);
            const has66Clearances = await dbGet('SELECT COUNT(*) as cnt FROM stock_eadi_clearances WHERE order_id = ?', [order66.id]);
            const alreadyHas66Item = existing66Items && existing66Items.length === 1 && existing66Items[0].sku === 'PAMQGPAU050';
            if (!alreadyHas66Item && (!has66Clearances || has66Clearances.cnt === 0)) {
                await dbRun('DELETE FROM stock_order_items WHERE order_id = ?', [order66.id]);
                await dbRun(`INSERT INTO stock_order_items (
                    order_id, sku, description, qty_ordered, qty_shipped, qty_backorder, unit_price_fob, total_price_fob, status, created_at, project_code, client_name
                ) VALUES (?, ?, ?, 3, 0, 0, 3400.00, 10200.00, 'PENDING', ?, 'PRJTEC000000066', 'TRUE BRANDS DISTRIBUIDORA DE PRODUTOS SAUDAVEIS S.A.')`, [
                    order66.id,
                    'PAMQGPAU050',
                    'SW-1328 Horizotal auger powder 3 side sealing packing machine (AFPP1328 + NR12)',
                    new Date().toISOString()
                ]);
            }

            await dbRun(`UPDATE projects SET
                supplier = 'Guangdong Shengwei Machinery Technology Co., Ltd.',
                import_supplier = 'Guangdong Shengwei Machinery Technology Co., Ltd.',
                import_invoice_number = 'SW20261116',
                import_total_fob_value = 10200.00
            WHERE code = 'PRJTEC000000066'`);
        }

        // PRJTEC000000056 / PO-PRJ056 (CLEAN UP): criar ordem apenas se não existir, NUNCA forçar regressão de stage ou fase se já existir
        const prj56 = await dbGet("SELECT * FROM projects WHERE code = 'PRJTEC000000056'");
        if (prj56) {
            const existingOrder56 = await dbGet("SELECT id, stage FROM stock_orders WHERE project_code = 'PRJTEC000000056' OR po_number = 'PO-PRJ056'");
            if (!existingOrder56) {
                let chk56 = safeJsonParse(prj56.checklist, {});
                delete chk56.import_order_deleted;
                delete chk56.import_order_unlinked;
                await dbRun(
                    "UPDATE projects SET checklist = ?, import_stage = COALESCE(import_stage, 'EM_FABRICACAO'), has_import_order = 1 WHERE code = 'PRJTEC000000056'",
                    [JSON.stringify(chk56)]
                );

                const now56 = new Date().toISOString();
                const insertRes56 = await dbRun(
                    `INSERT INTO stock_orders (
                        po_number, project_code, client_name, supplier_name, invoice_number,
                        currency, total_fob_value, stage, created_by, created_at, updated_at,
                        notes, customs_regime, destination_port, origin_port
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        'PO-PRJ056', 'PRJTEC000000056', prj56.client,
                        prj56.import_supplier || 'Brother Machinery Group Co., Ltd.',
                        prj56.import_invoice_number || 'BIT26-1014W',
                        prj56.import_currency || 'USD',
                        prj56.import_total_fob_value || 4850.00,
                        'EM_FABRICACAO', 'Sistema', now56, now56,
                        'Importação do Projeto Especial PRJTEC000000056 (CLEAN UP PRODUTOS OTICOS LTDA)',
                        'IMPORTACAO_DIRETA', 'Santos (SP)', 'Ningbo, China'
                    ]
                );
                const orderId56 = insertRes56.lastID;
                await dbRun(
                    `INSERT INTO stock_order_items (
                        order_id, sku, description, qty_ordered, qty_shipped, unit_price_fob, total_price_fob, status, created_at, project_code, client_name
                    ) VALUES (?, ?, ?, 1, 0, ?, ?, 'PENDING', ?, 'PRJTEC000000056', ?)`,
                    [
                        orderId56,
                        prj56.sku || 'HZGY100-6D',
                        prj56.project_name || 'Envasadora Automática de Líquidos 6 Bicos - Frascos 25ml',
                        prj56.import_total_fob_value || 4850.00,
                        prj56.import_total_fob_value || 4850.00,
                        now56,
                        prj56.client
                    ]
                );
                console.log('[CLEANUP] ✅ Card de Comex criado para CLEAN UP (PO-PRJ056).');
            }
        }

        await dbRun("INSERT OR IGNORE INTO system_migrations (name, applied_at) VALUES ('legacy_cleanup_orders_v1', ?)", [new Date().toISOString()]);
        console.log('[CLEANUP] ✅ Migração legada legacy_cleanup_orders_v1 concluída e travada definitivamente.');
    } catch (err) {
        console.error('[CLEANUP ERROR]:', err);
    }
}

// Sincronização automática de projetos em fase internacional (3, 4, 5) para o módulo de Importação & Estoque
async function syncImportProjectsToStockOrders() {
    try {
        const importProjects = await dbAll("SELECT * FROM projects WHERE fase IN (3, 4, 5) AND (motivoPerda IS NULL OR motivoPerda = '')");
        console.log("[SYNC-IMPORT] Verificando sincronização de " + importProjects.length + " projetos internacionais.");

        for (const p of importProjects) {
            let poNumber = 'PO-' + p.code.replace('PRJTEC000000', 'PRJ');
            if (p.code === 'PRJTEC000000001') poNumber = 'PO-PRJ01';
            else if (p.code === 'PRJTEC000000030') poNumber = 'PO-PRJ30';
            else if (p.code === 'PRJTEC000000031') poNumber = 'PO-PRJ31';
            else if (p.code === 'PRJTEC000000036') poNumber = 'PO-PRJ36';
            else if (p.code === 'PRJTEC000000026') poNumber = 'PO-PRJ26';
            else if (p.code === 'PRJTEC000000056') poNumber = 'PO-PRJ056';

            let chk = {};
            try { chk = p.checklist ? JSON.parse(p.checklist) : {}; } catch(e){}
            if (chk.import_order_deleted || chk.import_order_unlinked || p.fase >= 8 || p.motivoPerda) {
                // Usuário já excluiu ou desvinculou essa ordem manualmente ou projeto cancelado. Não recriar.
                continue;
            }

            const existing = await dbGet("SELECT id FROM stock_orders WHERE project_code = ? OR po_number = ?", [p.code, poNumber]);
            if (!existing) {
                let stage = 'PO_EMITIDA';
                if (p.fase === 4) stage = 'EM_FABRICACAO';
                else if (p.fase === 5) {
                    if (p.code === 'PRJTEC000000036') stage = 'ENTREPOSTADO_EADI';
                    else if (p.code === 'PRJTEC000000001') stage = 'EM_FABRICACAO';
                    else stage = 'PO_EMITIDA';
                }

                const now = new Date().toISOString();
                const supplier = (p.code === 'PRJTEC000000001' || p.code === 'PRJTEC000000030') ? 'Amy Machinery' : (p.code === 'PRJTEC000000036' ? 'Liracon/Amy' : 'Fornecedor Internacional');
                const customsRegime = (stage === 'ENTREPOSTADO_EADI') ? 'EADI_BAURU' : 'IMPORTACAO_DIRETA';
                const fobVal = parseFloat(p.import_total_fob_value) > 0 ? parseFloat(p.import_total_fob_value) : 0;

                const res = await dbRun(
                    "INSERT INTO stock_orders (" +
                    "po_number, project_code, client_name, supplier_name, invoice_number, " +
                    "currency, total_fob_value, stage, created_by, created_at, updated_at, " +
                    "notes, customs_regime, container_id, destination_port, origin_port" +
                    ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        poNumber, p.code, p.client, supplier, 'PI-' + p.code,
                        'USD', fobVal, stage, 'Sistema', now, now,
                        "Importação do Projeto Especial " + p.code + " (" + p.client + ")",
                        customsRegime, (stage === 'ENTREPOSTADO_EADI' ? 'MSDU-BAURU-01' : null),
                        'Santos (SP)', 'Ningbo, China'
                    ]
                );

                const orderId = res.lastID;
                const desc = (p.project_name || p.sku || 'Máquina Especial') + ' - Cliente: ' + p.client;

                await dbRun(
                    "INSERT INTO stock_order_items (" +
                    "order_id, sku, description, qty_ordered, qty_shipped, unit_price_fob, total_price_fob, status, created_at, project_code, client_name" +
                    ") VALUES (?, ?, ?, 1, 0, ?, ?, 'PENDING', ?, ?, ?)",
                    [orderId, p.sku || p.code, desc, fobVal, fobVal, now, p.code, p.client || null]
                );

                console.log("[SYNC-IMPORT] ✅ Ordem " + poNumber + " criada para o projeto " + p.code + " (" + p.client + ") na etapa " + stage);
            } else {
                await dbRun("UPDATE stock_orders SET project_code = ?, client_name = ? WHERE id = ? AND (project_code IS NULL OR client_name IS NULL)", [
                    p.code, p.client, existing.id
                ]);
            }
        }
    } catch (err) {
        console.error('[SYNC-IMPORT] Erro ao sincronizar projetos para stock_orders:', err);
    }
}

// Importação automática do cadastro de clientes
function importClientsCsvIfEmpty() {
    db.get("SELECT COUNT(*) as count FROM erp_clients", async (err, row) => {
        if (err) {
            console.error("[CSV IMPORT] Erro ao contar clientes ERP:", err.message);
            return;
        }
        if (row && row.count > 0) {
            console.log(`[CSV IMPORT] Banco já possui ${row.count} clientes cadastrados. Importação desnecessária.`);
            return;
        }

        const csvPath = path.join(__dirname, 'data', 'erp_clients.csv');
        if (!fs.existsSync(csvPath)) {
            console.log("[CSV IMPORT] Arquivo erp_clients.csv não encontrado para importação inicial em:", csvPath);
            return;
        }

        console.log("[CSV IMPORT] Iniciando importação automática do banco de clientes...");
        try {
            const dataStr = fs.readFileSync(csvPath, 'utf8');
            const lines = dataStr.split('\n');
            
            db.serialize(() => {
                db.run("BEGIN TRANSACTION");
                const stmt = db.prepare(`
                    INSERT OR REPLACE INTO erp_clients (
                        codigo, razao, fantasia, cnpj, cidade, uf, telefone, representante, email, segmento, data_cadastro, dt_bloqueio, tipo_bloqueio
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);

                let inserted = 0;
                for (let i = 1; i < lines.length; i++) {
                    const line = lines[i].trim();
                    if (!line) continue;
                    
                    const cols = line.split(';');
                    if (cols.length < 9) continue;

                    const codigo = cols[0];
                    const razao = cols[1];
                    const cnpj = cols[2];
                    const telefone = cols[3];
                    const email = cols[4];
                    const segmento = cols[5];
                    const data_cadastro = cols[6];
                    const dt_bloqueio = cols[7];
                    const tipo_bloqueio = cols[8];

                    stmt.run([
                        codigo,
                        razao,
                        '', // fantasia
                        cnpj,
                        '', // cidade
                        '', // uf
                        telefone,
                        '', // representante
                        email,
                        segmento,
                        data_cadastro,
                        dt_bloqueio,
                        tipo_bloqueio
                    ]);
                    inserted++;
                }

                stmt.finalize((err) => {
                    if (err) {
                        console.error("[CSV IMPORT] Erro no statement finalize:", err.message);
                        db.run("ROLLBACK");
                    } else {
                        db.run("COMMIT", () => {
                            console.log(`[CSV IMPORT] Sucesso! ${inserted} clientes importados.`);
                        });
                    }
                });
            });
        } catch (csvErr) {
            console.error("[CSV IMPORT] Falha ao processar arquivo CSV:", csvErr.message);
        }
    });
}

// Utilitários de Promessa para SQLite
const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
});

const dbAll = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows));
});

const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function(err) {
        err ? reject(err) : resolve(this);
    });
});

// Utilitário de Autocura (Self-Healing): Armazena backup de segurança de arquivos no SQLite
async function backupUploadedFileToDb(filePath, originalName, mimeType) {
    if (!filePath) return;
    try {
        if (!fs.existsSync(filePath)) return;
        const stats = fs.statSync(filePath);
        // Backup seguro no SQLite para arquivos até 8MB (cobre 100% de imagens comprimidas, PDFs e DWGs)
        if (stats.size > 8 * 1024 * 1024) return;
        const filename = path.basename(filePath);
        const fileBuffer = fs.readFileSync(filePath);
        const base64Data = fileBuffer.toString('base64');
        await dbRun(`INSERT OR REPLACE INTO attachment_backups (
            filename, original_name, mime_type, file_data, size_bytes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`, [
            filename,
            originalName || filename,
            mimeType || 'application/octet-stream',
            base64Data,
            stats.size,
            new Date().toISOString()
        ]);
        console.log(`[AUTOCURA] Backup redundante gravado no SQLite: ${filename} (${(stats.size / 1024).toFixed(1)} KB)`);
    } catch (e) {
        console.warn(`[AUTOCURA] Aviso: Não foi possível salvar cópia redundante no banco:`, e.message);
    }
}

/**
 * Utilitário Canônico de Construção Dinâmica de UPDATE SQL (Etapa 1 da Estabilização)
 * Garante mapeamento 100% à prova de falhas:
 * 1. Cada coluna adicionada ao SET possui rigorosamente seu parâmetro correspondente no mesmo índice.
 * 2. A cláusula WHERE e seus parâmetros são anexados ao final sem qualquer risco de offset ou 'undefined'.
 */
function buildDynamicUpdate(tableName, fields, whereClause, whereParams = []) {
    const keys = Object.keys(fields).filter(k => fields[k] !== undefined);
    if (keys.length === 0) {
        throw new Error('Nenhum campo fornecido para atualização na tabela ' + tableName);
    }
    const setClauses = keys.map(k => `\`${k}\` = ?`).join(', ');
    const sql = `UPDATE \`${tableName}\` SET ${setClauses} WHERE ${whereClause}`;
    const params = [...keys.map(k => fields[k]), ...(Array.isArray(whereParams) ? whereParams : [whereParams])];
    return { sql, params };
}

/**
 * Máquina de Estados Canônica da Fase do Projeto (Etapa 2 da Estabilização)
 * Autoridade absoluta sobre a fase do ciclo de vida do projeto no MRP Tecfag.
 */
function computeCanonicalProjectPhase(project) {
    if (!project) return 1;

    // Fases terminais/especiais têm precedência máxima
    if (project.motivoPerda || parseInt(project.fase) === 8 || project.is_archived === 1) {
        return 8; // Cancelado / Perdido / Arquivado Pós-Venda
    }

    let chk = {};
    if (project.checklist) {
        try {
            chk = typeof project.checklist === 'string' ? JSON.parse(project.checklist) : project.checklist;
        } catch (e) {
            chk = {};
        }
    }

    const isLocalStock = project.equipment_origin === 'Pronta Entrega (Estoque Local)';

    // SAT aprovado / entrega final
    if (chk.sat) {
        return 7; // Entregue & Homologado no Cliente
    }

    const f1Complete = !!(chk.diagnostico && chk.customizacao && chk.cotacao && chk.fluxograma && chk.planta_baixa);
    // Contrato ou proposta assinada pelo cliente conclui formalmente a Fase 2 (Comercial)
    const f2Complete = !!(chk.contrato || (chk.aprovacao && chk.contrato));
    const f3Complete = !!(chk.proforma && chk.cambio_sinal && chk.swift_pagamento);
    const f4Complete = !!(chk.producao && chk.embarque && chk.pagamento && chk.fedex);
    const f5Complete = !!(chk.transporte_maritimo && chk.desembaraco && chk.chegada_tecfag);

    const hasF6 = !!(chk.vistoria || chk.travas || chk.direcionamento || chk.logistica_saida || chk.startup);
    const hasF5 = !!(chk.transporte_maritimo || chk.desembaraco || chk.chegada_tecfag);
    const hasF4 = !!(chk.producao || chk.embarque || chk.pagamento || chk.fedex);
    const hasF3 = !!(chk.proforma || chk.cambio_sinal || chk.swift_pagamento);
    const hasF2 = !!(chk.aprovacao || chk.contrato);

    let calculated = 1;

    // Fluxo de Pronta Entrega (Estoque Local - pula Fases 3, 4 e 5 Comex)
    if (isLocalStock) {
        if (hasF6 || f2Complete) {
            calculated = 6; // Oficina, Setup & SAT
        } else if (hasF2 || f1Complete) {
            calculated = 2; // Comercial & Contrato
        } else {
            calculated = 1; // Engenharia & Escopo
        }
    } else {
        // Fluxo Padrão (Importação / Sob Encomenda):
        const importStage = project.import_stage;
        const hasArrivedDoca = importStage === 'DOCA_GALPAO' || importStage === 'DOCA_TECFAG' || hasF6 || f5Complete;
        const inPortOrEadi = ['ENTREPOSTADO_EADI', 'NO_PORTO_DESEMBARACO', 'NO_NAVIO'].includes(importStage) || hasF5 || f4Complete;
        const inFabrication = ['EM_FABRICACAO', 'PACKING_LIST_EMBARQUE'].includes(importStage) || hasF4 || f3Complete;
        const hasStartedImportChecklist = hasF3 || hasF4 || hasF5 || hasF6;
        const hasFormalImportOrder = !!(project.has_import_order && (project.import_order_id || project.import_po_number));
        const inComex = hasF3 || f2Complete || hasFormalImportOrder;

        if (hasArrivedDoca) {
            calculated = 6; // Oficina, Setup & SAT
        } else if (inPortOrEadi) {
            calculated = 5; // Trânsito Marítimo & EADI Bauru
        } else if (inFabrication) {
            calculated = 4; // Fabricação Internacional & Embarque
        } else if (inComex) {
            calculated = 3; // Proforma, Câmbio & PO Fornecedor
        } else if (hasF2 || f1Complete) {
            calculated = 2; // Pedido Fechado / Comercial & Financeiro
        } else {
            calculated = 1; // Engenharia de Aplicação & Viabilidade
        }

        // Trava de integridade: se não tem contrato formalizado nem início de importação/ordem de compra,
        // o card NUNCA pode ultrapassar a Fase 2
        if (!f2Complete && !hasStartedImportChecklist && !hasFormalImportOrder) {
            return Math.min(2, calculated);
        }
    }

    return calculated;
}

/**
 * Calcula a etapa canônica de importação / Comex com base no avanço dos checkboxes
 */
function computeCanonicalImportStage(project) {
    if (!project) return null;
    let chk = {};
    if (project.checklist) {
        try {
            chk = typeof project.checklist === 'string' ? JSON.parse(project.checklist) : project.checklist;
        } catch (e) {
            chk = {};
        }
    }
    const customsRegime = project.import_customs_regime || 'IMPORTACAO_DIRETA';

    // Fase 5/6: Chegada no galpão Tecfag
    if (chk.chegada_tecfag) {
        return 'DOCA_GALPAO';
    }
    // Fase 5: Desembaraço aduaneiro concluído
    if (chk.desembaraco) {
        return (customsRegime === 'EADI_BAURU') ? 'ENTREPOSTADO_EADI' : 'NO_PORTO_DESEMBARACO';
    }
    // Fase 5: Transporte marítimo internacional
    if (chk.transporte_maritimo) {
        return 'NO_NAVIO';
    }
    // Fase 4: Caixinhas 12 + (13 ou 14) concluídas (Liberação de embarque + prontidão de carga)
    if (chk.embarque && (chk.pagamento || chk.fedex)) {
        return 'PACKING_LIST_EMBARQUE';
    }
    // Fase 4: Caixinha 11 concluída (Monitoramento de Fabricação na Origem)
    if (chk.producao) {
        return 'EM_FABRICACAO';
    }
    // Fase 3: Proforma ou câmbio/sinal emitidos
    if (chk.proforma || chk.cambio_sinal || chk.swift_pagamento || project.import_invoice_number || project.has_import_order) {
        return 'PO_EMITIDA';
    }
    return project.import_stage || null;
}

/**
 * Localiza uma ordem em stock_orders por ID numérico ou por identificador virtual 'PRJ-...'
 * Caso seja um card virtual de projeto ('PRJ-PRJTEC...'), localiza a ordem existente ou
 * materializa a ordem principal do projeto em stock_orders de forma atômica e consistente.
 */
async function resolveOrMaterializeStockOrder(orderId, user = 'Sistema') {
    if (!orderId) return null;
    const strId = String(orderId).trim();

    if (strId.startsWith('PRJ-')) {
        const pCode = strId.replace('PRJ-', '').trim();
        const shortCode = pCode.replace(/^PRJTEC0+/, 'PRJ');
        let order = await dbGet('SELECT * FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number = ?', [pCode, shortCode, `PO-${shortCode}`]);
        if (!order) {
            const p = await dbGet('SELECT * FROM projects WHERE code = ? OR code = ?', [pCode, shortCode]);
            if (!p) return null;

            const canonStage = computeCanonicalImportStage(p) || p.import_stage || 'PO_EMITIDA';
            const fobVal = parseFloat(p.import_total_fob_value) > 0 ? parseFloat(p.import_total_fob_value) : 0;
            const poBase = `PO-${p.code.replace(/^PRJTEC0+/, 'PRJ')}`;
            const now = new Date().toISOString();

            let finalPo = poBase;
            const conflict = await dbGet('SELECT id FROM stock_orders WHERE LOWER(po_number) = LOWER(?)', [finalPo]);
            if (conflict) {
                finalPo = `${poBase}-${Date.now().toString().slice(-4)}`;
            }

            const rawSuppName = p.import_supplier || p.supplier || 'Fornecedor Internacional';
            const matchedSupp = await findMatchingStockSupplier(rawSuppName);
            const effTermsType = matchedSupp
                ? (matchedSupp.project_payment_terms_type || matchedSupp.payment_terms_type || null)
                : null;
            const effTermsDesc = matchedSupp
                ? ((matchedSupp.project_payment_terms_type ? matchedSupp.project_payment_terms_desc : matchedSupp.payment_terms_desc) || getPaymentTermsDefaultDesc(effTermsType))
                : null;

            const insertRes = await dbRun(
                `INSERT INTO stock_orders (
                    po_number, supplier_id, supplier_name, stage, project_code, client_name,
                    invoice_number, invoice_date, currency, total_fob_value,
                    payment_terms_type, payment_terms_desc,
                    container_id, vessel_name, bl_number, bl_date,
                    etd_date, eta_port_date, eta_warehouse_date, actual_arrival_date,
                    transport_mode, courier_service, tracking_number,
                    created_by, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    finalPo,
                    matchedSupp ? matchedSupp.id : null,
                    matchedSupp ? matchedSupp.name : rawSuppName,
                    canonStage,
                    p.code,
                    p.client || null,
                    p.import_invoice_number || `PI-${p.code.replace(/^PRJTEC0+/, 'PRJ')}`,
                    p.import_invoice_date || null,
                    p.import_currency || 'USD',
                    fobVal,
                    effTermsType,
                    effTermsDesc,
                    p.import_container_id || null,
                    p.import_vessel_name || null,
                    p.import_bl_number || null,
                    p.import_bl_date || null,
                    p.import_etd_date || null,
                    p.import_eta_port_date || p.import_eta_port || null,
                    p.import_eta_warehouse_date || p.import_eta_wh || null,
                    p.import_actual_arrival_date || p.import_actual_arrival || null,
                    p.import_transport_mode || 'MARITIMO',
                    p.import_courier_service || null,
                    p.import_tracking_number || null,
                    user || 'Sistema',
                    now,
                    now
                ]
            );

            const newOrderId = insertRes.lastID;
            if (p.sku || p.project_name) {
                await dbRun(
                    `INSERT INTO stock_order_items (order_id, sku, description, qty_ordered, unit_price_fob, total_price_fob, project_code, client_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [newOrderId, p.sku || 'MAQ-PROJETO', p.project_name || p.sku || 'Equipamento do Projeto', 1, fobVal, fobVal, p.code, p.client || null]
                );
            }

            if (fobVal > 0 && effTermsType) {
                await refreshOrderPaymentDates(newOrderId);
            }

            // Garante que o projeto tenha import_stage ativo e flags limpas
            let chk = {};
            try { chk = typeof p.checklist === 'string' ? JSON.parse(p.checklist || '{}') : (p.checklist || {}); } catch(e){}
            delete chk.import_order_deleted;
            delete chk.import_order_unlinked;
            await dbRun('UPDATE projects SET import_stage = ?, checklist = ?, has_import_order = 1, lastUpdate = ? WHERE code = ?', [
                canonStage,
                JSON.stringify(chk),
                now,
                p.code
            ]);

            order = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [newOrderId]);
        }
        return order;
    }

    // Se for ID numérico direto
    const order = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderId]);
    return order;
}

/**
 * Sincronizador Atômico de Itens de Importação (Etapa 3 da Estabilização)
 * Garante que a tabela filha stock_order_items reflita com precisão os itens
/**
 * Higieniza o SKU do item para evitar que parágrafos inteiros ou descrições comerciais de CRM
 * sejam inseridos na coluna SKU.
 */
function resolveCleanItemSku(itSku, itDesc, project) {
    if (itSku && typeof itSku === 'string') {
        const trimmed = itSku.trim();
        if (trimmed && trimmed.length <= 40) return trimmed;
        if (trimmed && trimmed.length > 40) {
            const firstWord = trimmed.split(/[\s,\-_]+/)[0];
            if (firstWord && firstWord.length >= 2 && firstWord.length <= 25) return firstWord.toUpperCase();
        }
    }
    if (itDesc && typeof itDesc === 'string') {
        const firstWords = itDesc.trim().split(/\s+/).slice(0, 2).join('-').toUpperCase().replace(/[^A-Z0-9\-_]/g, '');
        if (firstWords && firstWords.length >= 2) return firstWords.slice(0, 25);
    }
    if (project && project.code) {
        return project.code.replace(/^PRJTEC0+/, 'PRJ-');
    }
    return 'SKU-ITEM';
}

/**
 * Sincroniza os itens da fatura (stock_order_items) vinculados a uma ordem específica,
 * lidos pela IA ou salvos pelo operador, respeitando a integridade referencial do EADI.
 */
async function syncStockOrderItems(orderId, items, project) {
    if (!orderId || !Array.isArray(items) || items.length === 0) return;

    try {
        const hasClearances = await dbGet(`
            SELECT COUNT(*) as count 
            FROM stock_eadi_clearance_items ci
            JOIN stock_order_items oi ON ci.order_item_id = oi.id
            WHERE oi.order_id = ?
        `, [orderId]);

        const canSafelyDelete = !hasClearances || hasClearances.count === 0;

        if (canSafelyDelete) {
            if (project && project.code) {
                const shortCode = project.code.replace(/^PRJTEC0+/, 'PRJ');
                const ordRow = await dbGet('SELECT project_code FROM stock_orders WHERE id = ?', [orderId]);
                const isDedicatedOrder = ordRow && (ordRow.project_code === project.code || ordRow.project_code === shortCode);
                if (isDedicatedOrder) {
                    await dbRun(
                        `DELETE FROM stock_order_items WHERE order_id = ? AND (project_code = ? OR project_code = ? OR (project_code IS NULL AND COALESCE(is_project_item, 1) != 0))`,
                        [orderId, project.code, shortCode]
                    );
                } else {
                    await dbRun('DELETE FROM stock_order_items WHERE order_id = ? AND (project_code = ? OR project_code = ?)', [orderId, project.code, shortCode]);
                }
            } else {
                await dbRun('DELETE FROM stock_order_items WHERE order_id = ?', [orderId]);
            }
            const now = new Date().toISOString();
            for (const it of items) {
                const qty = parseFloat(it.qty_ordered) || 1;
                const unitFob = parseFloat(it.unit_price_fob) || 0;
                const totalFob = parseFloat(it.total_price_fob) || (qty * unitFob);
                const cleanSku = resolveCleanItemSku(it.sku, it.description, project);
                await dbRun(`INSERT INTO stock_order_items (
                    order_id, sku, description, ncm, qty_ordered, qty_shipped, unit_price_fob, total_price_fob, status, created_at, project_code, client_name
                ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'PENDING', ?, ?, ?)`, [
                    orderId,
                    cleanSku,
                    it.description || (project ? (project.project_name || 'Item de Importação') : 'Item de Importação'),
                    it.ncm || '',
                    qty,
                    unitFob,
                    totalFob,
                    now,
                    it.project_code || (project ? project.code : null),
                    it.client_name || (project ? project.client : null)
                ]);
            }
        } else {
            const existingItems = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ?', [orderId]);
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                const qty = parseFloat(it.qty_ordered) || 1;
                const unitFob = parseFloat(it.unit_price_fob) || 0;
                const totalFob = parseFloat(it.total_price_fob) || (qty * unitFob);
                const cleanSku = resolveCleanItemSku(it.sku, it.description, project);

                if (existingItems[i]) {
                    await dbRun(`UPDATE stock_order_items SET 
                        sku = ?, description = ?, ncm = ?, qty_ordered = ?, unit_price_fob = ?, total_price_fob = ?, project_code = COALESCE(?, project_code), client_name = COALESCE(?, client_name)
                        WHERE id = ?`, [
                        cleanSku || existingItems[i].sku,
                        it.description || existingItems[i].description,
                        it.ncm !== undefined ? it.ncm : existingItems[i].ncm,
                        qty,
                        unitFob,
                        totalFob,
                        it.project_code || (project ? project.code : null),
                        it.client_name || (project ? project.client : null),
                        existingItems[i].id
                    ]);
                } else {
                    await dbRun(`INSERT INTO stock_order_items (
                        order_id, sku, description, ncm, qty_ordered, qty_shipped, unit_price_fob, total_price_fob, status, created_at, project_code, client_name
                    ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'PENDING', ?, ?, ?)`, [
                        orderId,
                        cleanSku,
                        it.description || (project ? (project.project_name || 'Item de Importação') : 'Item de Importação'),
                        it.ncm || '',
                        qty,
                        unitFob,
                        totalFob,
                        new Date().toISOString(),
                        it.project_code || (project ? project.code : null),
                        it.client_name || (project ? project.client : null)
                    ]);
                }
            }
        }
    } catch (err) {
        console.warn('[SYNC STOCK ORDER ITEMS ERROR]', err.message);
    }
}

// ==========================================
// UTILITÁRIOS E MIDDLEWARES DE AUTENTICAÇÃO
// ==========================================

function hashPassword(password, salt) {
    if (!salt) {
        salt = crypto.randomBytes(16).toString('hex');
    }
    const hash = crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
    return { salt, hash };
}

function seedDefaultUsers() {
    const defaultUsers = [
        { username: 'admin', password: 'adm@tecfag99', role: 'ALL' },
        { username: 'gilson', password: 'eng#tecfag22', role: 'ALL', phone: '5519999999999' },
        { username: 'gilson@tecfag.com.br', password: 'eng#tecfag22', role: 'ALL', phone: '5519999999999' },
        { username: 'fernando', password: 'eng#tecfag22', role: 'ENGENHARIA' },
        { username: 'fernando@tecfag.com.br', password: 'eng#tecfag22', role: 'ENGENHARIA' },
        { username: 'engenharia', password: 'eng#tecfag22', role: 'ENGENHARIA' },
        { username: 'vendas', password: 'vend@tecfag01', role: 'VENDAS', phone: '5511999999999' },
        { username: 'compras', password: 'comp@tecfag33', role: 'COMPRAS' },
        { username: 'estoque', password: 'estq@tecfag44', role: 'ESTOQUE' },
        { username: 'tecnico', password: 'tec#tecfag88', role: 'TECNICO' },
        { username: 'gerente', password: 'pm#tecfag55', role: 'GERENTE' },
        { username: 'gerente_comercial', password: 'comercial#77', role: 'GERENTE_COMERCIAL' },
        { username: 'comercial', password: 'comercial#77', role: 'GERENTE_COMERCIAL' },
        { username: 'joao.lanza', password: 'diretor@10', role: 'DIRETOR' },
        { username: 'vendas1', password: 'vend@tecfag02', role: 'VENDAS' },
        { username: 'vendas2', password: 'vend@tecfag03', role: 'VENDAS' },
        { username: 'vendas3', password: 'vend@tecfag04', role: 'VENDAS' },
        { username: 'vendas4', password: 'vend@tecfag05', role: 'VENDAS' },
        { username: 'heilio', password: 'heilio#tecfag99', role: 'ALL' },
        { username: 'assistencia6@tecfag.com.br', password: 'heilio#tecfag99', role: 'ALL' },
        { username: 'vendas6', email: 'contato@tecfag.com.br', password: 'patricia#tecfag99', role: 'TECNICO' },
        { username: 'contato@tecfag.com.br', email: 'contato@tecfag.com.br', password: 'patricia#tecfag99', role: 'TECNICO' },
        { username: 'vendas6@tecfag.com.br', email: 'contato@tecfag.com.br', password: 'patricia#tecfag99', role: 'TECNICO' },
        { username: 'suporte2', password: 'tarcisio#tecfag99', role: 'ALL' },
        { username: 'suporte2@tecfag.com.br', password: 'tarcisio#tecfag99', role: 'ALL' },
        { username: 'adm@tecfag.com.br', email: 'adm@tecfag.com.br', password: 'jhenifer#tecfag99', role: 'COMPRAS' },
        { username: 'jhenifer', email: 'adm@tecfag.com.br', password: 'jhenifer#tecfag99', role: 'COMPRAS' },
        { username: 'jerlayne', password: 'jerlayne#tecfag99', role: 'RH' }
    ];

    defaultUsers.forEach((u) => {
        db.get('SELECT username FROM users WHERE username = ?', [u.username], (err, row) => {
            if (!err) {
                const { salt, hash } = hashPassword(u.password);
                const userEmail = u.email || (u.username.includes('@') ? u.username : null);
                if (!row) {
                    db.run('INSERT INTO users (username, password_hash, salt, role, phone, email) VALUES (?, ?, ?, ?, ?, ?)', [
                        u.username,
                        hash,
                        salt,
                        u.role,
                        u.phone || null,
                        userEmail
                    ]);
                } else {
                    db.run('UPDATE users SET password_hash = ?, salt = ?, role = ?, phone = COALESCE(phone, ?), email = COALESCE(?, email), must_change_password = 0 WHERE username = ?', [
                        hash,
                        salt,
                        u.role,
                        u.phone || null,
                        userEmail,
                        u.username
                    ]);
                }
            }
        });
    });

    // Usuários individuais sem sobrescrita de senha a cada restart (preserva troca de senha do usuário)
    const nonDestructiveUsers = [
        { username: 'willian', password: 'willian#tecfag99', role: 'ESTOQUE', email: 'operacional@valempack.com.br' },
        { username: 'marcio', password: 'marcio#tecfag99', role: 'ESTOQUE', email: 'almoxarifado2@tecfag.com.br' },
        { username: 'financeiro3@tecfag.com.br', password: 'fernanda#tecfag99', role: 'FINANCEIRO', email: 'financeiro3@tecfag.com.br' },
        { username: 'fernanda', password: 'fernanda#tecfag99', role: 'FINANCEIRO', email: 'financeiro3@tecfag.com.br' }
    ];
    nonDestructiveUsers.forEach((u) => {
        db.get('SELECT username, email FROM users WHERE LOWER(username) = LOWER(?)', [u.username], (err, row) => {
            if (!err) {
                if (!row) {
                    const { salt, hash } = hashPassword(u.password);
                    db.run('INSERT INTO users (username, password_hash, salt, role, phone, email, must_change_password) VALUES (?, ?, ?, ?, ?, ?, 0)', [
                        u.username,
                        hash,
                        salt,
                        u.role,
                        u.phone || null,
                        u.email || null
                    ]);
                } else if (u.email && !row.email) {
                    db.run('UPDATE users SET email = ? WHERE username = ?', [u.email, row.username]);
                }
            }
        });
    });
}

function seedSegmentTemplates() {
    const templates = {
        'MISTURADORES': '',
        'ENCAPSULADORAS': '',
        'GOMAS': '',
        'DOSAGEM_SEMIAUTOMATICA': '',
        'DOSAGEM_EMPACOTAMENTO': '',
        'ENVASE': '',
        'FECHAMENTO_TAMPAGEM': '',
        'VACUO_TERMOFORMADORAS': '',
        'ROTULADORAS': '',
        'TERMOENCOLHIVEL': '',
        'FINAL_LINHA': '',
        'PROJETOS_ESPECIAIS': '',
        'SELADORAS_CONTINUAS': ''
    };

    Object.entries(templates).forEach(([seg, tpl]) => {
        db.get('SELECT segment FROM segment_templates WHERE segment = ?', [seg], (err, row) => {
            if (!err) {
                if (!row) {
                    db.run('INSERT INTO segment_templates (segment, template) VALUES (?, ?)', [seg, tpl]);
                } else {
                    // Update existing templates to clean them up as requested
                    db.run('UPDATE segment_templates SET template = ? WHERE segment = ?', [tpl, seg]);
                }
            }
        });
    });
}

function seedDefaultStockSuppliers() {
    const defaultSuppliers = [
        {
            name: 'Zhejiang Hengwei Machinery Co., Ltd.',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 40,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '120_DAYS_BL',
            payment_terms_desc: '100% em 120 dias direto após embarque/B/L',
            contact_person: 'Grace Chen',
            notes: 'Fornecedor principal de seladoras contínuas, esteiras e datadores'
        },
        {
            name: 'Wenzhou Dingye Machinery Co., Ltd.',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 35,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '120_DAYS_BL',
            payment_terms_desc: '100% em 120 dias direto após embarque/B/L',
            contact_person: 'David Liu',
            notes: 'Linha de seladoras automáticas e enfardadeiras'
        },
        {
            name: 'Mosun Packing Machinery Co., Ltd.',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 45,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '30_70_90D_BL',
            payment_terms_desc: '30% Sinal na Proforma e 70% em 90 dias após B/L',
            contact_person: 'Kevin Wang',
            notes: 'Empacotadoras verticais automáticas (VFFS) e dosadores'
        },
        {
            name: 'Zhejiang Chovyting Machinery Co., Ltd.',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 45,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '30_70_BL_COPY',
            payment_terms_desc: '30% Sinal na Proforma e 70% contra cópia do B/L',
            contact_person: 'Sunny Zhao',
            notes: 'Corte e solda e máquinas de embalagens plásticas'
        },
        {
            name: 'Brother Machinery Group Co., Ltd.',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 30,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '120_DAYS_BL',
            payment_terms_desc: '100% em 120 dias direto após embarque/B/L',
            project_payment_terms_type: '25_25_30_20_BL',
            project_payment_terms_desc: '25% Sinal Proforma + 25% B/L + 30% (60d B/L) + 20% (90d B/L)',
            contact_person: 'Jacky',
            notes: 'Seladoras de pedal, vácuo e arqueadoras'
        },
        {
            name: 'Hualian Machinery Group Co., Ltd.',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 35,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '30_70_BL_COPY',
            payment_terms_desc: '30% Sinal na Proforma e 70% contra cópia do B/L',
            contact_person: 'Linda Lin',
            notes: 'Seladoras industriais e embaladoras a vácuo'
        },
        {
            name: 'Ningbo Yuyao Packaging Co., Ltd.',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 40,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '120_DAYS_BL',
            payment_terms_desc: '100% em 120 dias direto após embarque/B/L',
            contact_person: 'Sales Dept',
            notes: 'Linha de embaladoras, seladoras e máquinas de embalagem'
        },
        {
            name: 'Ningbo July Packaging Co., Ltd.',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 35,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '120_DAYS_BL',
            payment_terms_desc: '100% em 120 dias direto após embarque/B/L',
            contact_person: 'Sales Dept',
            notes: 'Linha de embalagens, válvulas desgaseificadoras e acessórios'
        },
        {
            name: 'Guangdong Shengwei Machinery Technology Co., Ltd.',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 35,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '30_70_BL_COPY',
            payment_terms_desc: '30% Sinal na Proforma e 70% contra cópia do B/L',
            contact_person: 'Sales Dept',
            notes: 'Linha de máquinas e equipamentos industriais de embalagem e tecnologia'
        },
        {
            name: 'Wenzhou Urban Machinery Co.,Ltd',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 40,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '30_70_BL_COPY',
            payment_terms_desc: '30% Sinal na Proforma e 70% contra cópia do B/L',
            contact_person: 'Sales Dept',
            notes: 'Fabricante de máquinas e linhas de embalagem (Wenzhou, China)'
        },
        {
            name: 'Shanghai Royal Pharmaceutical Machinery Co., Ltd',
            country: 'China',
            currency: 'USD',
            lead_time_fabrication_days: 40,
            lead_time_sea_days: 35,
            lead_time_port_days: 15,
            lead_time_warehouse_days: 3,
            payment_terms_type: '30_70_BL_COPY',
            payment_terms_desc: '30% Sinal na Proforma e 70% contra cópia do B/L',
            contact_person: 'Sales Dept',
            notes: 'Fabricante de máquinas farmacêuticas e industriais (Shanghai, China)'
        }
    ];

    defaultSuppliers.forEach((s) => {
        db.get('SELECT id FROM stock_suppliers WHERE LOWER(name) = LOWER(?)', [s.name], (err, row) => {
            if (!err && !row) {
                db.run(`INSERT INTO stock_suppliers (
                    name, country, currency, lead_time_fabrication_days, lead_time_sea_days,
                    lead_time_port_days, lead_time_warehouse_days, payment_terms_type, payment_terms_desc,
                    project_payment_terms_type, project_payment_terms_desc,
                    contact_person, notes, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
                    s.name, s.country, s.currency, s.lead_time_fabrication_days, s.lead_time_sea_days,
                    s.lead_time_port_days, s.lead_time_warehouse_days, s.payment_terms_type, s.payment_terms_desc,
                    s.project_payment_terms_type || null, s.project_payment_terms_desc || null,
                    s.contact_person, s.notes, new Date().toISOString()
                ]);
            }
        });
    });

    setTimeout(autoRelinkOrphanedEadiClearanceItems, 2000);
    setTimeout(autoFixBrotherMachineryOrders, 3000);
    setTimeout(autoFixInvoiceBIT26_0404W, 4000);
    setTimeout(autoHealCustomPaymentInstallments, 4500);
    setTimeout(autoFixInvoiceBIT26_1004W3, 5000);
    setTimeout(migrateBrotherProjectPaymentTermsV1, 5500);
    setTimeout(autoFixInvoiceBIT26_0606W, 6000);
    setTimeout(autoFixInvoiceBIT26_0616W, 8000);
    setTimeout(autoFixInvoiceHL26CP009098, 10000);
    setTimeout(autoRelinkOrphanedEadiClearanceItems, 11500);
}

// Verifica se uma ordem já possui seus itens sincronizados ou baixas EADI registradas, impedindo recriação destrutiva de IDs
async function shouldSkipLegacyItemRewrite(orderId, expectedCount) {
    const existingItems = await dbAll('SELECT id FROM stock_order_items WHERE order_id = ?', [orderId]);
    if (existingItems && existingItems.length === expectedCount) {
        return true;
    }
    const clearances = await dbGet('SELECT COUNT(*) as cnt FROM stock_eadi_clearances WHERE order_id = ?', [orderId]);
    if (clearances && clearances.cnt > 0) {
        return true;
    }
    return false;
}

// Rotina idempotente de auto-cura: reconecta baixas de D.I./DUIMP do EADI cujos order_item_id ficaram órfãos após recriação legada de itens
async function autoRelinkOrphanedEadiClearanceItems() {
    try {
        // 1. Limpar eventuais cabeçalhos vazios de stock_eadi_clearances que não possuam nenhum item vinculado
        const emptyHeaders = await dbAll(`
            SELECT c.id, c.di_number, c.order_id
            FROM stock_eadi_clearances c
            LEFT JOIN stock_eadi_clearance_items ci ON ci.clearance_id = c.id
            GROUP BY c.id
            HAVING COUNT(ci.id) = 0
        `);
        for (const eh of (emptyHeaders || [])) {
            await dbRun('DELETE FROM stock_eadi_clearances WHERE id = ?', [eh.id]);
            console.log(`[EADI AUTO-HEAL] Cabeçalho vazio de D.I. "${eh.di_number}" (ID #${eh.id}, Ordem #${eh.order_id}) removido.`);
        }

        // 2. Localizar itens de baixa (stock_eadi_clearance_items) cujo order_item_id não existe mais em stock_order_items da mesma ordem
        const orphanedRows = await dbAll(`
            SELECT 
                ci.id as ci_id,
                ci.clearance_id,
                ci.order_item_id as old_order_item_id,
                ci.sku,
                ci.qty_cleared,
                ci.unit_price_fob,
                c.order_id,
                c.di_number
            FROM stock_eadi_clearance_items ci
            JOIN stock_eadi_clearances c ON ci.clearance_id = c.id
            LEFT JOIN stock_order_items oi ON ci.order_item_id = oi.id
            WHERE oi.id IS NULL OR oi.order_id != c.order_id
            ORDER BY c.order_id ASC, ci.qty_cleared DESC, ci.id ASC
        `);

        if (!orphanedRows || orphanedRows.length === 0) {
            return;
        }

        const normExact = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, '');
        const normAlnum = (s) => String(s || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

        const byOrder = {};
        for (const row of orphanedRows) {
            if (!byOrder[row.order_id]) byOrder[row.order_id] = [];
            byOrder[row.order_id].push(row);
        }

        let totalRelinked = 0;

        for (const orderIdStr of Object.keys(byOrder)) {
            const orderId = parseInt(orderIdStr, 10);
            const orderItems = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ? ORDER BY id ASC', [orderId]);
            if (!orderItems || orderItems.length === 0) continue;

            // Somar baixas já válidas por item para respeitar capacidade admitida de linhas com mesmo SKU (ex: DGF-H300 9 un vs 1 un)
            const validClearances = await dbAll(`
                SELECT ci.order_item_id, SUM(ci.qty_cleared) as valid_cleared
                FROM stock_eadi_clearance_items ci
                JOIN stock_eadi_clearances c ON ci.clearance_id = c.id
                JOIN stock_order_items oi ON ci.order_item_id = oi.id AND oi.order_id = c.order_id
                WHERE c.order_id = ?
                GROUP BY ci.order_item_id
            `, [orderId]);

            const assignedCleared = {};
            const capacity = {};
            for (const it of orderItems) {
                assignedCleared[it.id] = 0;
                capacity[it.id] = it.qty_eadi_admitted > 0
                    ? it.qty_eadi_admitted
                    : (it.qty_shipped > 0 ? it.qty_shipped : it.qty_ordered);
            }
            for (const vc of (validClearances || [])) {
                assignedCleared[vc.order_item_id] = vc.valid_cleared || 0;
            }

            const orphans = byOrder[orderId];
            for (const ci of orphans) {
                const targetExact = normExact(ci.sku);
                const targetAlnum = normAlnum(ci.sku);
                const qtyNeeded = parseInt(ci.qty_cleared, 10) || 1;
                const ciPrice = parseFloat(ci.unit_price_fob) || 0;

                let candidates = orderItems.filter(it => normExact(it.sku) === targetExact);
                if (candidates.length === 0 && targetAlnum) {
                    candidates = orderItems.filter(it => normAlnum(it.sku) === targetAlnum);
                }
                if (candidates.length === 0 && targetAlnum) {
                    candidates = orderItems.filter(it => {
                        const itAlnum = normAlnum(it.sku);
                        return itAlnum && (itAlnum.includes(targetAlnum) || targetAlnum.includes(itAlnum));
                    });
                }
                if (candidates.length === 0) continue;

                // Priorizar linha com capacidade disponível suficiente (preferindo encaixe exato da quantidade)
                const fitting = candidates.filter(it => (capacity[it.id] - (assignedCleared[it.id] || 0)) >= qtyNeeded);
                let chosen = null;

                if (fitting.length > 0) {
                    fitting.sort((a, b) => {
                        const remA = capacity[a.id] - (assignedCleared[a.id] || 0);
                        const remB = capacity[b.id] - (assignedCleared[b.id] || 0);
                        const exactA = remA === qtyNeeded ? 0 : 1;
                        const exactB = remB === qtyNeeded ? 0 : 1;
                        if (exactA !== exactB) return exactA - exactB;
                        if (ciPrice > 0) {
                            const pDiffA = Math.abs((parseFloat(a.unit_price_fob) || 0) - ciPrice);
                            const pDiffB = Math.abs((parseFloat(b.unit_price_fob) || 0) - ciPrice);
                            if (Math.abs(pDiffA - pDiffB) > 0.01) return pDiffA - pDiffB;
                        }
                        return remA - remB;
                    });
                    chosen = fitting[0];
                } else {
                    // Fallback: escolher o candidato com maior saldo disponível restante
                    candidates.sort((a, b) => {
                        const remA = capacity[a.id] - (assignedCleared[a.id] || 0);
                        const remB = capacity[b.id] - (assignedCleared[b.id] || 0);
                        return remB - remA;
                    });
                    chosen = candidates[0];
                }

                if (chosen) {
                    await dbRun('UPDATE stock_eadi_clearance_items SET order_item_id = ? WHERE id = ?', [chosen.id, ci.ci_id]);
                    assignedCleared[chosen.id] = (assignedCleared[chosen.id] || 0) + qtyNeeded;
                    totalRelinked++;
                }
            }

            // Garantir qty_eadi_admitted preenchido caso a ordem esteja no EADI
            const ord = await dbGet('SELECT po_number, stage FROM stock_orders WHERE id = ?', [orderId]);
            if (ord && ord.stage === 'ENTREPOSTADO_EADI') {
                for (const it of orderItems) {
                    if (!it.qty_eadi_admitted || it.qty_eadi_admitted <= 0) {
                        const adm = it.qty_shipped > 0 ? it.qty_shipped : it.qty_ordered;
                        await dbRun('UPDATE stock_order_items SET qty_eadi_admitted = ? WHERE id = ?', [adm, it.id]);
                    }
                }
            }
            console.log(`[EADI AUTO-HEAL] ✅ Ordem #${orderId} (${ord ? ord.po_number : ''}): baixas reconectadas com sucesso.`);
        }

        if (totalRelinked > 0) {
            console.log(`[EADI AUTO-HEAL] Total de ${totalRelinked} item(ns) de D.I./DUIMP reconectados aos IDs atuais de stock_order_items.`);
        }
    } catch (err) {
        console.error('[EADI AUTO-HEAL ERROR]', err.message);
    }
}

// Rotina de auto-cura para restaurar ordens com parcelamento customizado 25/25/50
async function autoHealCustomPaymentInstallments() {
    try {
        const customOrders = await dbAll("SELECT * FROM stock_orders WHERE payment_terms_type != '25_25_30_20_BL' AND payment_terms_desc LIKE '%25% / 25% / 50%'");
        for (const ord of customOrders) {
            if (ord.payment_terms_type === '25_25_30_20_BL') continue;
            const pays = await dbAll("SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC", [ord.id]);
            if (pays.length === 3 && parseFloat(pays[1].percentage) === 25 && parseFloat(pays[2].percentage) === 50) {
                const total = parseFloat(ord.total_fob_value) || 8800;
                const p1Amt = Math.round(total * 0.25 * 100) / 100;
                const p1Date = ord.invoice_date || pays[0].due_date || '2026-10-26';
                
                await dbRun("UPDATE stock_orders SET payment_terms_type = 'CUSTOM', payment_terms_desc = '25% Sinal / 25% B/L / 50% (90d B/L)' WHERE id = ?", [ord.id]);
                
                // Se a parcela 1 foi corrompida com "100% Saldo", restaura
                if (pays[0].description.includes('100% Saldo') || pays[0].amount_currency > (total * 0.4)) {
                    await dbRun("UPDATE stock_order_payments SET description = '25% Sinal na Proforma / Início Fabricação', percentage = 25, amount_currency = ?, due_date = ? WHERE id = ?", [
                        p1Amt, p1Date, pays[0].id
                    ]);
                    console.log(`[AUTO-HEAL PAYMENTS] ✅ Parcela #1 da ordem ${ord.po_number} restaurada para 25% (${p1Amt})!`);
                }
            }
        }
    } catch (e) {
        console.error('[AUTO-HEAL PAYMENTS ERROR]', e.message);
    }
}

// Configura a condição oficial de projetos da Brother (25% Proforma + 25% B/L + 30% 60d B/L + 20% 90d B/L)
// mantendo compras de estoque Brother em 120_DAYS_BL, e reajusta de forma única os projetos Brother ativos preservando pagamentos feitos.
async function migrateBrotherProjectPaymentTermsV1() {
    try {
        const brother = await dbGet("SELECT * FROM stock_suppliers WHERE LOWER(name) LIKE '%brother%' ORDER BY id ASC LIMIT 1");
        if (!brother) return;

        const targetTermsType = '25_25_30_20_BL';
        const targetTermsDesc = '25% Sinal Proforma + 25% B/L + 30% (60d B/L) + 20% (90d B/L)';

        // 1. Garantir que Brother tenha a regra padrão de PROJETOS preenchida sem alterar a regra de ESTOQUE (120_DAYS_BL)
        if (!brother.project_payment_terms_type) {
            await dbRun(
                `UPDATE stock_suppliers SET project_payment_terms_type = ?, project_payment_terms_desc = ? WHERE id = ?`,
                [targetTermsType, targetTermsDesc, brother.id]
            );
            console.log(`[BROTHER PROJECT TERMS] ✅ Fornecedor "${brother.name}" configurado: Estoque=${brother.payment_terms_type} | Projetos=${targetTermsType}`);
        }

        // 2. Migração única (travada via system_migrations) para reajustar os cards de PROJETOS da Brother existentes
        const migrationKey = 'brother_project_terms_25_25_30_20_v1';
        const alreadyApplied = await dbGet('SELECT name FROM system_migrations WHERE name = ?', [migrationKey]);
        if (alreadyApplied) return;

        const addDaysUtc = (dateStr, days) => {
            let d = new Date((dateStr || '2026-11-02') + 'T12:00:00Z');
            if (isNaN(d.getTime())) d = new Date();
            d.setUTCDate(d.getUTCDate() + days);
            return d.toISOString().split('T')[0];
        };

        const brotherProjectOrders = await dbAll(`
            SELECT * FROM stock_orders
            WHERE (supplier_id = ? OR LOWER(supplier_name) LIKE '%brother%')
              AND project_code IS NOT NULL AND TRIM(project_code) != ''
              AND stage != 'CANCELADO'
            ORDER BY id ASC
        `, [brother.id]);

        const now = new Date().toISOString();
        let migratedCount = 0;

        for (const ord of brotherProjectOrders) {
            const existingPays = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [ord.id]);
            const paySum = existingPays.reduce((acc, p) => acc + (parseFloat(p.amount_currency) || 0), 0);

            let effectiveFob = parseFloat(ord.total_fob_value) || 0;
            let effectiveInvDate = ord.invoice_date;
            let effectiveInvNum = ord.invoice_number;
            let effectiveSuppName = ord.supplier_name;

            // Saneamento pontual de PO-PRJTEC000000022 (Proforma Brother BIT26-1024W - MG Corporate - US$ 40.650,00)
            if (ord.po_number === 'PO-PRJTEC000000022' && effectiveFob < 1000 && Math.abs(paySum - 40650) < 5) {
                effectiveFob = 40650.00;
                effectiveInvNum = (!effectiveInvNum || effectiveInvNum.startsWith('PI-PRJ')) ? 'BIT26-1024W' : effectiveInvNum;
                effectiveInvDate = effectiveInvDate || '2026-10-26';
                effectiveSuppName = brother.name;
            } else if ((!effectiveSuppName || effectiveSuppName === 'Fornecedor Internacional') && ord.supplier_id === brother.id) {
                effectiveSuppName = brother.name;
            }

            if (!effectiveInvDate && ord.project_code) {
                const prj = await dbGet('SELECT import_invoice_date, import_total_fob_value FROM projects WHERE code = ?', [ord.project_code]);
                if (prj && prj.import_invoice_date) {
                    effectiveInvDate = prj.import_invoice_date;
                }
                if (!(effectiveFob > 0) && prj && parseFloat(prj.import_total_fob_value) > 0) {
                    effectiveFob = parseFloat(prj.import_total_fob_value);
                }
            }
            if (!effectiveInvDate) effectiveInvDate = '2026-11-02';
            if (!(effectiveFob > 0) && paySum > 0) effectiveFob = paySum;

            // Segurança: nunca sobrescrever se alguma parcela além da #1 já estiver PAGA ou com SWIFT
            const hasLaterPaid = existingPays.slice(1).some(p => p.status === 'PAID' || !!p.swift_file_path);
            if (hasLaterPaid) {
                console.warn(`[BROTHER PROJECT TERMS] Ordem #${ord.id} (${ord.po_number}) possui parcelas #2+ já pagas; pulando redivisão.`);
                continue;
            }

            const currency = ord.currency || 'USD';
            const p1Amt = Math.round(effectiveFob * 0.25 * 100) / 100;
            const p2Amt = Math.round(effectiveFob * 0.25 * 100) / 100;
            const p3Amt = Math.round(effectiveFob * 0.30 * 100) / 100;
            const p4Amt = Math.round((effectiveFob - p1Amt - p2Amt - p3Amt) * 100) / 100;

            const blBase = ord.bl_date || ord.etd_date || ord.fabrication_end_date ||
                (existingPays[1] && existingPays[1].due_date ? existingPays[1].due_date.split('T')[0] : null) ||
                addDaysUtc(effectiveInvDate, 30);

            const p2Due = blBase;
            const p3Due = addDaysUtc(blBase, 60);
            const p4Due = addDaysUtc(blBase, 90);

            const oldP1 = existingPays[0] || null;
            if (oldP1) {
                // Atualiza a Parcela #1 IN-PLACE para preservar integralmente ID, status PAID, data de pagamento, SWIFT, câmbio e notas
                await dbRun(`
                    UPDATE stock_order_payments
                    SET installment_number = 1,
                        description = '25% Sinal na Proforma / Início Fabricação',
                        percentage = 25,
                        amount_currency = ?,
                        currency = ?
                    WHERE id = ?
                `, [p1Amt, currency, oldP1.id]);

                await dbRun('DELETE FROM stock_order_payments WHERE order_id = ? AND id != ?', [ord.id, oldP1.id]);
            } else {
                const isPrj30Paid = ord.project_code === 'PRJTEC000000030' || ord.po_number === 'PO-PRJTEC000000030';
                await dbRun(`
                    INSERT INTO stock_order_payments (
                        order_id, installment_number, description, percentage, amount_currency, currency,
                        due_date, status, payment_date, created_at
                    ) VALUES (?, 1, '25% Sinal na Proforma / Início Fabricação', 25, ?, ?, ?, ?, ?, ?)
                `, [
                    ord.id,
                    p1Amt,
                    currency,
                    effectiveInvDate,
                    isPrj30Paid ? 'PAID' : 'PENDING',
                    isPrj30Paid ? '2026-11-03' : null,
                    now
                ]);
            }

            const pendingInstallments = [
                { num: 2, pct: 25, amt: p2Amt, due: p2Due, desc: '25% Saldo contra cópia do B/L' },
                { num: 3, pct: 30, amt: p3Amt, due: p3Due, desc: '30% Saldo - 60 dias após data do B/L' },
                { num: 4, pct: 20, amt: p4Amt, due: p4Due, desc: '20% Saldo - 90 dias após data do B/L' }
            ];
            for (const inst of pendingInstallments) {
                await dbRun(`
                    INSERT INTO stock_order_payments (
                        order_id, installment_number, description, percentage, amount_currency, currency,
                        due_date, status, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
                `, [ord.id, inst.num, inst.desc, inst.pct, inst.amt, currency, inst.due, now]);
            }

            await dbRun(`
                UPDATE stock_orders
                SET supplier_id = ?,
                    supplier_name = ?,
                    invoice_number = ?,
                    invoice_date = ?,
                    total_fob_value = ?,
                    payment_terms_type = ?,
                    payment_terms_desc = ?,
                    updated_at = ?
                WHERE id = ?
            `, [
                brother.id,
                effectiveSuppName,
                effectiveInvNum,
                effectiveInvDate,
                effectiveFob,
                targetTermsType,
                targetTermsDesc,
                now,
                ord.id
            ]);

            migratedCount++;
            console.log(`[BROTHER PROJECT TERMS] ✅ Ordem #${ord.id} (${ord.po_number} / ${effectiveInvNum}) reajustada para 25/25/30(60d)/20(90d) | FOB: $${effectiveFob}`);
        }

        await dbRun('INSERT OR IGNORE INTO system_migrations (name, applied_at) VALUES (?, ?)', [migrationKey, now]);
        if (migratedCount > 0) {
            await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
                now,
                '#a855f7',
                `<strong>[ACORDO BROTHER PROJETOS]</strong> ${migratedCount} cards de projetos da <strong>${brother.name}</strong> reajustados para a condição oficial <strong>25% Proforma + 25% B/L + 30% (60d B/L) + 20% (90d B/L)</strong> (preservando sinais já pagos e mantendo containers de estoque em 120d B/L).`
            ]);
        }
    } catch (err) {
        console.error('[BROTHER PROJECT TERMS MIGRATION ERROR]', err.message);
    }
}

// Correção idempotente da ordem PO-PRJ065 (Invoice BIT26-1004W3 - Piller Mecânica de Precisão)
async function autoFixInvoiceBIT26_1004W3() {
    try {
        const order = await dbGet(`
            SELECT * FROM stock_orders 
            WHERE invoice_number = 'BIT26-1004W3' 
               OR po_number = 'PO-PRJ065' 
               OR project_code = 'PRJTEC000000065'
            ORDER BY CASE WHEN invoice_number = 'BIT26-1004W3' THEN 0 ELSE 1 END
            LIMIT 1
        `);
        if (!order) return;

        // Idempotente: só atua se o FOB ou as parcelas pendentes ainda estiverem contaminados pelo legado (~36.363,64)
        const currentFob = parseFloat(order.total_fob_value) || 0;
        const existingPays = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [order.id]);
        const sumPays = existingPays.reduce((acc, p) => acc + (parseFloat(p.amount_currency) || 0), 0);
        const isFobContaminated = Math.abs(currentFob - 36363.64) < 5 || (order.invoice_number === 'BIT26-1004W3' && currentFob > 30000);
        const isPaysContaminated = Math.abs(sumPays - 36363.64) < 5 || (order.invoice_number === 'BIT26-1004W3' && sumPays > 30000);
        if (!isFobContaminated && !isPaysContaminated) {
            return;
        }

        const now = new Date().toISOString();
        const correctFob = 8450.00;
        const invDate = order.invoice_date || '2026-09-14';
        const termsDesc = '25%T/T IN ADVANCE AND 50% AGAINST BL 25% IN 90 DAYS AFTER B/L';

        await dbRun(`
            UPDATE stock_orders 
            SET total_fob_value = ?, 
                invoice_number = 'BIT26-1004W3', 
                invoice_date = ?, 
                currency = 'USD',
                payment_terms_type = 'CUSTOM',
                payment_terms_desc = ?,
                updated_at = ?
            WHERE id = ?
        `, [correctFob, invDate, termsDesc, now, order.id]);

        const hasClearances = await dbGet(`
            SELECT COUNT(*) as count 
            FROM stock_eadi_clearance_items ci
            JOIN stock_order_items oi ON ci.order_item_id = oi.id
            WHERE oi.order_id = ?
        `, [order.id]);

        if ((!hasClearances || hasClearances.count === 0) && isFobContaminated) {
            await dbRun('DELETE FROM stock_order_items WHERE order_id = ? AND COALESCE(is_project_item, 1) != 0', [order.id]);
            await dbRun(`
                INSERT INTO stock_order_items (
                    order_id, sku, description, qty_ordered, qty_shipped, unit_price_fob, total_price_fob, status, created_at, project_code, client_name
                ) VALUES (?, ?, ?, 1, 0, ?, ?, 'PENDING', ?, ?, ?)
            `, [
                order.id,
                'DZB-450S',
                'Servo Flow Packing Machine 220V/60HZ 1P (SUS304, Film label applicator, Date printer, Dual punching Euro hole + Air vent, Portuguese HMI)',
                correctFob,
                correctFob,
                now,
                order.project_code || 'PRJTEC000000065',
                order.client_name || 'PILLER MECANICA DE PRECISAO LTDA'
            ]);
        }

        const hasPaid = existingPays.some(p => p.status === 'PAID' || !!p.swift_file_path);
        if (!hasPaid) {
            let blBase = order.bl_date || order.etd_date;
            if (!blBase) {
                const dEst = new Date(invDate + 'T12:00:00Z');
                dEst.setUTCDate(dEst.getUTCDate() + 30);
                blBase = dEst.toISOString().split('T')[0];
            }
            const d90 = new Date(blBase + 'T12:00:00Z');
            d90.setUTCDate(d90.getUTCDate() + 90);
            const p3Date = d90.toISOString().split('T')[0];

            await dbRun('DELETE FROM stock_order_payments WHERE order_id = ?', [order.id]);
            const targetPays = [
                { num: 1, pct: 25, amt: 2112.50, desc: '25% Sinal na Proforma / Início Fabricação', due: invDate },
                { num: 2, pct: 50, amt: 4225.00, desc: '50% Saldo contra cópia do B/L', due: blBase },
                { num: 3, pct: 25, amt: 2112.50, desc: '25% Saldo - 90 dias após data do B/L', due: p3Date }
            ];
            for (const tp of targetPays) {
                await dbRun(`
                    INSERT INTO stock_order_payments (
                        order_id, installment_number, description, percentage, amount_currency, currency, due_date, status, created_at
                    ) VALUES (?, ?, ?, ?, ?, 'USD', ?, 'PENDING', ?)
                `, [order.id, tp.num, tp.desc, tp.pct, tp.amt, tp.due, now]);
            }
        } else {
            await syncOrderPaymentsAfterInvoiceExtraction(order.id, correctFob, termsDesc);
        }

        const prjCode = order.project_code || 'PRJTEC000000065';
        const prjItemsJson = JSON.stringify([{
            item_no: 1,
            sku: 'DZB-450S',
            description: 'Servo Flow Packing Machine 220V/60HZ 1P',
            qty_ordered: 1,
            unit_price_fob: correctFob,
            total_price_fob: correctFob,
            project_code: prjCode
        }]);
        await dbRun(`
            UPDATE projects 
            SET import_total_fob_value = ?, 
                import_invoice_number = 'BIT26-1004W3', 
                import_invoice_date = ?, 
                import_currency = 'USD',
                import_items = ?,
                lastUpdate = ?
            WHERE code = ?
        `, [correctFob, invDate, prjItemsJson, now, prjCode]);

        console.log('[AUTO-FIX BIT26-1004W3] ✅ PO-PRJ065 (PRJTEC000000065) corrigida com sucesso para US$ 8.450,00 (DZB-450S | 25% / 50% / 25%)!');
    } catch (err) {
        console.error('[AUTO-FIX BIT26-1004W3 ERROR]', err.message);
    }
}

// Rotina de auditoria para vincular as 4 invoices a Brother Machinery Group Co., Ltd.
async function autoFixBrotherMachineryOrders() {
    try {
        const brother = await dbGet("SELECT id, name FROM stock_suppliers WHERE LOWER(name) LIKE '%brother%' LIMIT 1");
        if (!brother) {
            console.warn('[SUPPLY CHAIN AUTO-FIX] Fornecedor Brother Machinery não encontrado no cadastro.');
            return;
        }

        const targetInvoices = ['0626W', '260808W2', '0808W3', '0808W4'];
        for (const token of targetInvoices) {
            const orders = await dbAll(`
                SELECT id, po_number, invoice_number, supplier_name 
                FROM stock_orders 
                WHERE invoice_number LIKE ? OR po_number LIKE ?
            `, [`%${token}%`, `%${token}%`]);

            for (const order of orders) {
                if (order.supplier_name !== brother.name || order.supplier_id !== brother.id) {
                    console.log(`[SUPPLY CHAIN AUTO-FIX] Atualizando ordem #${order.id} (${order.po_number} / ${order.invoice_number}) para fornecedor "${brother.name}"...`);
                    await dbRun(`
                        UPDATE stock_orders 
                        SET supplier_id = ?, supplier_name = ?, updated_at = ?
                        WHERE id = ?
                    `, [brother.id, brother.name, new Date().toISOString(), order.id]);
                }
            }
        }
        console.log('[SUPPLY CHAIN AUTO-FIX] Invoices da Brother Machinery Group verificadas e atualizadas com sucesso.');
    } catch (err) {
        console.error('[SUPPLY CHAIN AUTO-FIX BROTHER ERROR]', err.message);
    }
}

// Rotina de auditoria e correção automática da ordem BIT26-0404W (40 itens)
async function autoFixInvoiceBIT26_0404W() {
    try {
        const order = await dbGet("SELECT * FROM stock_orders WHERE invoice_number LIKE '%BIT26-0404W%' OR po_number LIKE '%BIT26-0404W%' LIMIT 1");
        if (!order) return;

        const correctItems = [
            { sku: 'ATB1000', desc: 'AUTOMATIC TURN TABLE', qty: 1, price: 1500.00 },
            { sku: 'ABF-30', desc: 'AUTOMATIC FILLING & CAPPING MACHINE + 2 VIBRATING MACHINES', qty: 1, price: 21000.00 },
            { sku: 'BCC', desc: 'CORNER CONVEYOR', qty: 1, price: 1500.00 },
            { sku: 'ARLB160A', desc: 'AUTOMATIC LABELING MACHINE', qty: 1, price: 4500.00 },
            { sku: 'BOTTLE-DOWN-CONVEYOR', desc: 'AUTOMATIC BOTTLE DOWN CONVEYOR', qty: 1, price: 1500.00 },
            { sku: 'BZH-120', desc: 'AUTOMATIC CARTONING MACHINE', qty: 1, price: 18800.00 },
            { sku: 'ACLB160C', desc: 'DOUBLE SIDE CORNER LABELING MACHINE', qty: 1, price: 8500.00 },
            { sku: 'CT1000', desc: 'COLLECTION CONVEYOR', qty: 1, price: 1000.00 },
            { sku: 'LINE-CONTROL-BOX', desc: 'LINE CONTROL BOX', qty: 1, price: 3000.00 },
            { sku: 'ABF-30', desc: 'PERISTALTIC PUMP', qty: 1, price: 1600.00 },
            { sku: 'BF650', desc: 'SIDE SEALER', qty: 2, price: 5000.00 },
            { sku: 'EW220', desc: 'CHECK WEIGHER', qty: 1, price: 4800.00 },
            { sku: 'DHZ-450A', desc: 'CAPPING MACHINE', qty: 20, price: 250.00 },
            { sku: 'DGF2-500', desc: '2NOZZLE FILLING MACHINE FOR PASTE', qty: 10, price: 600.00 },
            { sku: 'DGF2-1000', desc: '2NOZZLE FILLING MACHINE FOR PASTE', qty: 10, price: 740.00 },
            { sku: 'MT-50', desc: 'LABELING MACHINE', qty: 20, price: 330.00 },
            { sku: 'MT-50P', desc: 'LABELING MACHINE WITH PRINTER', qty: 20, price: 500.00 },
            { sku: 'DGF1000', desc: 'FILLING MACHINE FOR PASTE', qty: 20, price: 420.00 },
            { sku: 'DYF1000', desc: 'FILLING MACHINE FOR LIQUID', qty: 10, price: 300.00 },
            { sku: 'BF850/250', desc: 'SIDE SEALER', qty: 1, price: 6500.00 },
            { sku: 'ARLB160A', desc: 'AUTOMATIC LABELING MACHINE', qty: 2, price: 2150.00 },
            { sku: 'ARLB160B', desc: 'AUTOMATIC LABELING MACHINE', qty: 2, price: 2150.00 },
            { sku: 'ATB1000', desc: 'AUTOMATIC TURN TABLE', qty: 2, price: 750.00 },
            { sku: 'ARLM-200B', desc: 'AUTOMATIC LABELING MACHINE BIG JAR', qty: 1, price: 3400.00 },
            { sku: 'CH-125', desc: 'TUBE SEALER', qty: 5, price: 1000.00 },
            { sku: 'FL2000A', desc: 'INDUCTION SEALER', qty: 3, price: 620.00 },
            { sku: 'FL2000AS', desc: 'INDUCTION SEALER', qty: 3, price: 820.00 },
            { sku: 'LGYS-4000A', desc: 'INDUCTION SEALER', qty: 1, price: 1600.00 },
            { sku: 'LGYS-SSJ', desc: 'CONVEYOR FOR INDUCTION SEALER', qty: 1, price: 550.00 },
            { sku: 'RC1M', desc: 'ROLLER CONVEYOR', qty: 5, price: 130.00 },
            { sku: 'RC2M', desc: 'ROLLER CONVEYOR', qty: 5, price: 260.00 },
            { sku: 'RC2M/D', desc: 'ROLLER CONVEYOR WITH MOTOR', qty: 5, price: 520.00 },
            { sku: 'FRD1000W', desc: 'SOLID-INKER PRINTING SEALER', qty: 30, price: 195.00 },
            { sku: 'FRD1000LW', desc: 'SOLID-INKER PRINTING SEALER', qty: 30, price: 210.00 },
            { sku: 'SF150W/P', desc: 'BAND SEALER', qty: 10, price: 140.00 },
            { sku: 'SF150LW/P', desc: 'BAND SEALER', qty: 10, price: 155.00 },
            { sku: 'RF-102', desc: 'POWDER FEEDER', qty: 2, price: 1150.00 },
            { sku: 'FZL-S500(CHIPS TYPE)', desc: 'VITERCAL PACKING MACHINE', qty: 5, price: 1300.00 },
            { sku: 'BSD1535S', desc: 'SHRINKING MACHINE', qty: 2, price: 900.00 }
        ];

        // Verificar se ARLM-200B está incorreto com 30 unidades (somente se não houver baixas EADI)
        const has0404Clearances = await dbGet('SELECT COUNT(*) as cnt FROM stock_eadi_clearances WHERE order_id = ?', [order.id]);
        const arlm = await dbGet("SELECT * FROM stock_order_items WHERE order_id = ? AND sku = 'ARLM-200B'", [order.id]);
        if (arlm && arlm.qty_ordered === 30 && (!has0404Clearances || has0404Clearances.cnt === 0)) {
            console.log('[SUPPLY CHAIN AUTO-FIX] Corrigindo itens da ordem PO-BIT26-0404W...');
            await dbRun("DELETE FROM stock_order_items WHERE order_id = ?", [order.id]);
            for (const it of correctItems) {
                await dbRun(`INSERT INTO stock_order_items (
                    order_id, sku, description, qty_ordered, qty_shipped, qty_backorder, unit_price_fob, total_price_fob, status, notes, created_at
                ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, 'ORDERED', '', ?)`, [
                    order.id, it.sku, it.desc, it.qty, it.price, (it.qty * it.price), new Date().toISOString()
                ]);
            }
            await dbRun("UPDATE stock_orders SET total_fob_value = 185820.00 WHERE id = ?", [order.id]);
            console.log('[SUPPLY CHAIN AUTO-FIX] Ordem PO-BIT26-0404W atualizada com sucesso com 40 itens corretos!');
        }

        // Saneamento cirúrgico e idempotente do EADI de PO-BIT26-0404W:
        // 1) Remove eventual AJUSTE-INVENTARIO fantasma criado por jhenifer em 09/12/2026
        // 2) Restaura in-place (preservando os IDs) qty_ordered, qty_shipped, qty_eadi_admitted (248 un.) e preços FOB ($185,820.00) conforme Invoice/Packing List BIT26-0404W
        // 3) Reconcilia as 2 adições de ATB1000 da DUIMP 26BR0002688966-9 (1 un. @ $1,500 na Linha 1 + 2 un. @ $750 na Linha 24 = 84 un. / $49,685.00), resultando no saldo físico exato de 164 un. ($136,135.00)
        const jheniferGhostClearances = await dbAll(
            `SELECT id FROM stock_eadi_clearances
             WHERE order_id = ? AND di_number = 'AJUSTE-INVENTARIO'
               AND (LOWER(created_by) LIKE '%jhenifer%' OR LOWER(created_by) = 'adm@tecfag.com.br')`,
            [order.id]
        );
        const current0404Items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ? ORDER BY id ASC', [order.id]);
        const hasInflatedAdmitted = current0404Items.some(it => (it.qty_eadi_admitted || 0) > (it.qty_ordered || 0));
        const sum0404Fob = current0404Items.reduce((s, it) => s + ((it.qty_ordered || 0) * (parseFloat(it.unit_price_fob) || 0)), 0);
        const hasFobMismatch = current0404Items.length === correctItems.length && Math.abs(sum0404Fob - 185820) > 5;

        if (jheniferGhostClearances.length > 0 || hasInflatedAdmitted || hasFobMismatch) {
            console.log(`[EADI SANITIZE BIT26-0404W] Iniciando saneamento idempotente do saldo de PO-BIT26-0404W (order_id=${order.id})...`);

            // 1. Remover AJUSTE-INVENTARIO fantasma da jhenifer
            for (const gc of jheniferGhostClearances) {
                await dbRun('DELETE FROM stock_eadi_clearance_items WHERE clearance_id = ?', [gc.id]);
                await dbRun('DELETE FROM stock_eadi_clearances WHERE id = ?', [gc.id]);
            }

            // 2. Restaurar in-place os 39 itens originais preservando seus IDs
            if (current0404Items.length === correctItems.length) {
                for (let idx = 0; idx < correctItems.length; idx++) {
                    const row = current0404Items[idx];
                    const target = correctItems[idx];
                    if ((row.sku || '').trim().toUpperCase() === target.sku.trim().toUpperCase()) {
                        await dbRun(
                            `UPDATE stock_order_items
                             SET description = ?,
                                 qty_ordered = ?,
                                 qty_shipped = ?,
                                 qty_eadi_admitted = ?,
                                 unit_price_fob = ?,
                                 total_price_fob = ?,
                                 status = 'SHIPPED'
                             WHERE id = ?`,
                            [
                                target.desc,
                                target.qty,
                                target.qty,
                                target.qty,
                                target.price,
                                Math.round(target.qty * target.price * 100) / 100,
                                row.id
                            ]
                        );
                    }
                }
            }

            await dbRun('UPDATE stock_orders SET total_fob_value = 185820.00 WHERE id = ?', [order.id]);

            // 3. Reconciliar as 2 adições de ATB1000 na DUIMP 26BR0002688966-9 (Item 00001: 1 un @ $1500; Item 00010: 2 un @ $750)
            const duimp0404 = await dbGet(
                `SELECT id FROM stock_eadi_clearances WHERE order_id = ? AND di_number LIKE '%2688966%' LIMIT 1`,
                [order.id]
            );
            const atbRows = current0404Items.filter(it => (it.sku || '').trim().toUpperCase() === 'ATB1000');
            if (duimp0404 && atbRows.length === 2) {
                const atbLine1 = atbRows[0]; // Linha 1 da Invoice: 1 un @ $1,500.00
                const atbLine24 = atbRows[1]; // Linha 24 da Invoice: 2 un @ $750.00

                const existingAtbCl1 = await dbGet(
                    'SELECT * FROM stock_eadi_clearance_items WHERE clearance_id = ? AND order_item_id = ?',
                    [duimp0404.id, atbLine1.id]
                );
                const existingAtbCl24 = await dbGet(
                    'SELECT * FROM stock_eadi_clearance_items WHERE clearance_id = ? AND order_item_id = ?',
                    [duimp0404.id, atbLine24.id]
                );

                if (existingAtbCl1) {
                    await dbRun(
                        `UPDATE stock_eadi_clearance_items
                         SET qty_cleared = 1, unit_price_fob = 1500.00, total_price_fob = 1500.00
                         WHERE id = ?`,
                        [existingAtbCl1.id]
                    );
                } else {
                    await dbRun(
                        `INSERT INTO stock_eadi_clearance_items (clearance_id, order_item_id, sku, qty_cleared, unit_price_fob, total_price_fob)
                         VALUES (?, ?, 'ATB1000', 1, 1500.00, 1500.00)`,
                        [duimp0404.id, atbLine1.id]
                    );
                }

                if (existingAtbCl24) {
                    await dbRun(
                        `UPDATE stock_eadi_clearance_items
                         SET qty_cleared = 2, unit_price_fob = 750.00, total_price_fob = 1500.00
                         WHERE id = ?`,
                        [existingAtbCl24.id]
                    );
                } else {
                    await dbRun(
                        `INSERT INTO stock_eadi_clearance_items (clearance_id, order_item_id, sku, qty_cleared, unit_price_fob, total_price_fob)
                         VALUES (?, ?, 'ATB1000', 2, 750.00, 1500.00)`,
                        [duimp0404.id, atbLine24.id]
                    );
                }
            }

            await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
                new Date().toISOString(),
                '#10b981',
                `<strong>[AUDITORIA EADI]</strong> Saldo do container <strong>PO-BIT26-0404W</strong> reconciliado com Invoice/Packing List oficial (248 un. admitidas / US$ 185.820,00) e DUIMP <strong>26BR0002688966-9</strong> (84 un. nacionalizadas / US$ 49.685,00). Saldo físico real: <strong>164 máquinas (US$ 136.135,00)</strong>.`
            ]);
            console.log('[EADI SANITIZE BIT26-0404W] ✅ Saneamento concluído: 248 admitidas, 84 baixadas na DUIMP, 164 de saldo físico real!');
        }
    } catch (err) {
        console.error('[SUPPLY CHAIN AUTO-FIX ERROR]', err.message);
    }
}

// Rotina de auditoria e correção automática da ordem BIT26-0606W (29 itens)
async function autoFixInvoiceBIT26_0606W() {
    try {
        const order = await dbGet("SELECT * FROM stock_orders WHERE invoice_number LIKE '%BIT26-0606W%' OR po_number LIKE '%BIT26-0606W%' LIMIT 1");
        if (!order) return;

        const correctItems = [
            { sku: 'FZL-S500', desc: 'VITERCAL PACKING MACHINE', qty: 5, price: 1510.00 },
            { sku: 'FZL-200B', desc: 'VITERCAL PACKING MACHINE', qty: 10, price: 630.00 },
            { sku: 'FZL-200S', desc: 'VITERCAL PACKING MACHINE', qty: 10, price: 550.00 },
            { sku: 'FZL-240B2', desc: 'VITERCAL PACKING MACHINE', qty: 10, price: 670.00 },
            { sku: 'FZL-240S2', desc: 'VITERCAL PACKING MACHINE', qty: 9, price: 600.00 },
            { sku: 'FZL-300B', desc: 'VITERCAL PACKING MACHINE', qty: 5, price: 730.00 },
            { sku: 'FZL-300S', desc: 'VITERCAL PACKING MACHINE', qty: 5, price: 620.00 },
            { sku: 'FZL-350B', desc: 'VITERCAL PACKING MACHINE', qty: 5, price: 750.00 },
            { sku: 'FZL-390B', desc: 'VITERCAL PACKING MACHINE', qty: 5, price: 870.00 },
            { sku: 'BF650', desc: 'AUTOMATIC SIDE SEALER', qty: 1, price: 5000.00 },
            { sku: 'BF850/25', desc: 'AUTOMATIC SIDE SEALER', qty: 1, price: 6500.00 },
            { sku: 'DGF-H1000', desc: 'SEMI-AUTOMATIC FILLING MACHINE', qty: 10, price: 825.00 },
            { sku: 'DGF-H300', desc: 'SEMI-AUTOMATIC FILLING MACHINE', qty: 1, price: 720.00 },
            { sku: 'FQL450A', desc: 'SEMI-AUTOMATIC L-BAR SEALER', qty: 4, price: 550.00 },
            { sku: 'FZL-240S2', desc: 'VITERCAL PACKING MACHINE', qty: 1, price: 600.00 },
            { sku: 'HZGG1000-2D', desc: 'AUTOMATIC FILLING MACHINE', qty: 2, price: 3740.00 },
            { sku: 'HZGG1000-4D', desc: 'AUTOMATIC FILLING MACHINE', qty: 1, price: 4740.00 },
            { sku: 'HZGY1000-4D', desc: 'AUTOMATIC FILLING MACHINE', qty: 1, price: 4140.00 },
            { sku: 'DGF-H300', desc: 'SEMI-AUTOMATIC FILLING MACHINE', qty: 9, price: 720.00 },
            { sku: 'FL2000A', desc: 'INDUCTION SEALER', qty: 5, price: 620.00 },
            { sku: 'FL2000AS', desc: 'INDUCTION SEALER', qty: 5, price: 820.00 },
            { sku: 'ARLB160A', desc: 'AUTOMATIC LABELING MACHINE', qty: 1, price: 2150.00 },
            { sku: 'ARLB160B', desc: 'AUTOMATIC LABELING MACHINE', qty: 1, price: 2150.00 },
            { sku: 'ATB1000', desc: 'AUTOMATIC TURN TABLE', qty: 3, price: 750.00 },
            { sku: 'BL-1650P', desc: 'AUTOMATIC WRAPPING MACHINE', qty: 3, price: 1600.00 },
            { sku: 'FRD-1000W(LEFT TO RIGHT)', desc: 'SOLID-INKER PRINTING SEALER', qty: 10, price: 195.00 },
            { sku: 'FRD1000LW/SL100', desc: 'SOLID-INKER PRINTING SEALER', qty: 8, price: 320.00 },
            { sku: 'CH-125', desc: 'TUBE SEALER', qty: 5, price: 1000.00 },
            { sku: 'FQL450T', desc: 'SEMI-AUTOMATIC L-BAR SEALER', qty: 4, price: 680.00 }
        ];

        if (await shouldSkipLegacyItemRewrite(order.id, correctItems.length)) {
            return;
        }

        console.log('[SUPPLY CHAIN AUTO-FIX] Sincronizando itens da ordem PO-BIT26-0606W...');
        await dbRun("DELETE FROM stock_order_items WHERE order_id = ?", [order.id]);
        for (const it of correctItems) {
            await dbRun(`INSERT INTO stock_order_items (
                order_id, sku, description, qty_ordered, qty_shipped, qty_backorder, unit_price_fob, total_price_fob, status, notes, created_at
            ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, 'ORDERED', '', ?)`, [
                order.id, it.sku, it.desc, it.qty, it.price, (it.qty * it.price), new Date().toISOString()
            ]);
        }
        await dbRun("UPDATE stock_orders SET total_fob_value = 123190.00 WHERE id = ?", [order.id]);
        console.log('[SUPPLY CHAIN AUTO-FIX] Ordem PO-BIT26-0606W atualizada com sucesso com 29 itens corretos!');
    } catch (err) {
        console.error('[SUPPLY CHAIN AUTO-FIX 0606W ERROR]', err.message);
    }
}

// Rotina de auditoria e correção automática da ordem BIT26-0616W (31 itens revisados)
async function autoFixInvoiceBIT26_0616W() {
    try {
        const order = await dbGet("SELECT * FROM stock_orders WHERE invoice_number LIKE '%BIT26-0616W%' OR po_number LIKE '%BIT26-0616W%' LIMIT 1");
        if (!order) {
            console.log('[SUPPLY CHAIN AUTO-FIX 0616W] Ordem BIT26-0616W não encontrada.');
            return;
        }

        const correctItems = [
            { sku: 'BF-650', desc: 'SIDE SEALER MODEL: BF-650', qty: 1, price: 5000.00 },
            { sku: 'BF-850/25', desc: 'SIDE SEALER MODEL: BF-850/25 (CONTAINER #1)', qty: 1, price: 6500.00 },
            { sku: 'BRP30P', desc: 'ROBOT PALLETIZER WITH 1M CONVEYOR MODEL: BRP30P(STANDARD BLUE GRIPER)', qty: 1, price: 7300.00 },
            { sku: 'BRP30P', desc: 'ROBOT PALLETIZER WITH 1M CONVEYOR MODEL: BRP30P(COMBI BLUE GRIPER)', qty: 1, price: 7300.00 },
            { sku: 'ATB1000', desc: 'AUTOMATIC TURN TABLE MODEL: ATB1000', qty: 8, price: 750.00 },
            { sku: 'ARLB160A', desc: 'AUTOMATIC LABELING MACHINE MODEL: ARLB160A', qty: 2, price: 2150.00 },
            { sku: 'ARLB160B', desc: 'AUTOMATIC LABELING MACHINE MODEL: ARLB160B', qty: 2, price: 2150.00 },
            { sku: 'FL2000A', desc: 'INDUCTION SEALER MODEL: FL2000A', qty: 3, price: 620.00 },
            { sku: 'FL2000AS', desc: 'INDUCTION SEALER MODEL: FL2000AS', qty: 3, price: 820.00 },
            { sku: 'ARLM-200B', desc: 'AUTOMATIC LABELING MACHINE BIG JAR MODEL: ARLM-200B', qty: 1, price: 3400.00 },
            { sku: 'LGYS-4000A', desc: 'INDUCTION SEALER MODEL: LGYS-4000A', qty: 3, price: 1600.00 },
            { sku: 'LGYS-SSJ', desc: 'CONVEYOR FOR INDUCTION SEALER MODEL: LGYS-SSJ', qty: 3, price: 550.00 },
            { sku: 'FRD1000LW', desc: 'SOLID-INKER PRINTING SEALER MODEL: FRD1000LW', qty: 20, price: 210.00 },
            { sku: 'FRD1000W', desc: 'SOLID-INKER PRINTING SEALER MODEL: FRD1000W(L TO RIGHT)', qty: 10, price: 210.00 },
            { sku: 'SM10H', desc: 'STRAPPING MACHINE MODEL: SM10H', qty: 5, price: 240.00 },
            { sku: 'HP241C', desc: 'COLOR TAPE PRINTING MACHINE MODEL: HP241C', qty: 20, price: 110.00 },
            { sku: 'FXJ6060', desc: 'CARTON SEALER MODEL: FXJ6060', qty: 5, price: 680.00 },
            { sku: 'VH-200A', desc: 'V-MIXER MODEL: VH-200A', qty: 1, price: 5500.00 },
            { sku: 'DHZ-550B', desc: 'CAPPING MACHINE MODEL: DHZ-550B', qty: 10, price: 650.00 },
            { sku: 'BF-850/25', desc: 'SIDE SEALER MODEL: BF-850/25 (CONTAINER #2)', qty: 1, price: 6500.00 },
            { sku: 'ERC7M/D', desc: 'EXTEN ROLLER CONVEYOR WITH MOTOR MODEL: ERC7M/D', qty: 3, price: 2800.00 },
            { sku: 'HZGY500-6D', desc: 'AUTOMATIC 6NOZZLE FILLING MACHINE FOR LIQUID MODEL: HZGY500-6D', qty: 1, price: 4350.00 },
            { sku: 'BTB600A', desc: 'TABLE TYPE TURN TABLE MODEL: BTB600A', qty: 3, price: 1360.00, notes: 'Fatura indica 3 un a US$ 680 com Total US$ 4.080' },
            { sku: 'BTB600B', desc: 'TABLE TYPE TURN TABLE MODEL: BTB600B', qty: 3, price: 1360.00, notes: 'Fatura indica 3 un a US$ 680 com Total US$ 4.080' },
            { sku: 'BTF-50Y', desc: 'TABLE TYPE 4NOZZLE FILLING MACHINE FOR LIQUID MODEL: BTF-50Y(10-50ML)', qty: 3, price: 2450.00 },
            { sku: 'BTF-500Y', desc: 'TABLE TYPE 4NOZZLE FILLING MACHINE FOR LIQUID MODEL: BTF-500Y(50-500ML)', qty: 3, price: 2450.00 },
            { sku: 'BTF-50G', desc: 'TABLE TYPE 2NOZZLE FILLING MACHINE FOR PASTE MODEL: BTF-50G(10-50ML)', qty: 3, price: 700.00 },
            { sku: 'BTF-500G', desc: 'TABLE TYPE 2NOZZLE FILLING MACHINE FOR PASTE MODEL: BTF-500G(50-500ML)', qty: 3, price: 700.00 },
            { sku: 'TRLB120A', desc: 'TABLE TYPE LABELING MACHINE MODEL: TRLB120A(HOLDING)', qty: 5, price: 1500.00 },
            { sku: 'TRLB120B', desc: 'TABLE TYPE LABELING MACHINE MODEL: TRLB120B(LINEAR)', qty: 5, price: 1500.00 },
            { sku: 'BTC60', desc: 'TABLE TYPE INDUCTION SEALER MODEL: BTC60', qty: 6, price: 1300.00 }
        ];

        if (await shouldSkipLegacyItemRewrite(order.id, correctItems.length)) {
            return;
        }

        console.log('[SUPPLY CHAIN AUTO-FIX] Sincronizando itens da ordem PO-BIT26-0616W...');
        await dbRun("DELETE FROM stock_order_items WHERE order_id = ?", [order.id]);
        for (const it of correctItems) {
            await dbRun(`INSERT INTO stock_order_items (
                order_id, sku, description, qty_ordered, qty_shipped, qty_backorder, unit_price_fob, total_price_fob, status, notes, created_at
            ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, 'ORDERED', ?, ?)`, [
                order.id, it.sku, it.desc, it.qty, it.price, (it.qty * it.price), it.notes || '', new Date().toISOString()
            ]);
        }
        await dbRun("UPDATE stock_orders SET total_fob_value = 149080.00 WHERE id = ?", [order.id]);
        await refreshOrderPaymentDates(order.id);
        console.log('[SUPPLY CHAIN AUTO-FIX] Ordem PO-BIT26-0616W atualizada com sucesso com 31 itens (US$ 149.080,00)!');
    } catch (err) {
        console.error('[SUPPLY CHAIN AUTO-FIX 0616W ERROR]', err.message);
    }
}

// Rotina de auditoria e correção automática da ordem HL26CP009098-BRTC07 (Hualian, 13 itens / 282 peças conforme Packing List & Invoice)
async function autoFixInvoiceHL26CP009098() {
    try {
        const order = await dbGet("SELECT * FROM stock_orders WHERE invoice_number LIKE '%HL26CP009098%' OR po_number LIKE '%HL26CP009098%' LIMIT 1");
        if (!order) {
            console.log('[SUPPLY CHAIN AUTO-FIX HL009098] Ordem HL26CP009098 não encontrada.');
            return;
        }

        const correctItems = [
            { sku: 'BSF-5640LG', desc: 'Automatic L-Seal Cutting Machine (Portuguese touch screen with Tecfag logo) 220V/60Hz, 1P', qty: 2, price: 3200.00, notes: 'Volumes 1-2 (2 W/C)' },
            { sku: 'BSF-5545LE', desc: 'Side Sealing Machine (Portuguese touch screen with Tecfag logo) 220V/60Hz, 1P', qty: 2, price: 4700.00, notes: 'Volumes 3-4 (2 W/C)' },
            { sku: 'BSF-5640LG', desc: 'Automatic L-Seal Cutting Machine (Portuguese touch screen with Tecfag logo) 220V/60Hz, 1P', qty: 1, price: 3200.00, notes: 'Volume 5 (1 W/C)' },
            { sku: 'HLCDXGZ-1', desc: 'Automatic Capping Machine (201 S/S, 220, 60Hz, 1P, suitable for Cap dia 20~100mm, Bottle dia φ20-115mm, Bottle height 70-250mm), with 1 guide rail', qty: 1, price: 4215.00, notes: 'Volumes 8-9 (2 W/C)' },
            { sku: 'BS-6535LA', desc: 'Shrink Tunnel (rod conveyor, with 150mm height adjustment foot stand)- 220V/60Hz, 1P', qty: 5, price: 527.00, notes: 'Volumes 10-14 (5 W/C)' },
            { sku: 'HLSF-1600', desc: 'Electric handheld capping machine', qty: 100, price: 59.50, notes: 'Volumes 15-19 (5 PKG)' },
            { sku: 'HLSF-1750', desc: 'Pneumatic handheld capping machine', qty: 100, price: 98.00, notes: 'Volumes 20-32 (13 PKG)' },
            { sku: 'HLCDXGZ-1', desc: 'Automatic Capping Machine (201 S/S, 220, 60Hz, 1P, suitable for Cap dia 20~100mm, Bottle dia φ20-115mm, Bottle height 70-250mm), with 1 guide rail', qty: 3, price: 4215.00, notes: 'Volumes 37-42 (6 W/C)' },
            { sku: 'HL-P', desc: 'Semi-automatic roller wheel bottle cap tightening machine (201 S/S housing) 220V/60HZ,1P', qty: 15, price: 490.00, notes: 'Volumes 43-57 (15 W/C)' },
            { sku: 'HL-CO2', desc: '40W Laser printer 220V 60Hz 1P', qty: 3, price: 1795.00, notes: 'Volumes 58-63 (6 PKG)' },
            { sku: 'A03', desc: 'Manual filler', qty: 50, price: 60.00, notes: 'Volumes 64-113 (50 CTN)' },
            { sku: 'DOMESTIC FREIGHT', desc: 'Domestic freight charge for 40HQ containers', qty: 1, price: 1280.00, notes: 'Frete interno até porto Ningbo' },
            { sku: 'SINOSURE INTEREST', desc: 'Sinosure 90 days interest', qty: 1, price: 748.23, notes: 'Juros prazo Sinosure 90 dias' }
        ];

        if (await shouldSkipLegacyItemRewrite(order.id, correctItems.length)) {
            return;
        }

        console.log('[SUPPLY CHAIN AUTO-FIX] Sincronizando itens e quantidades da ordem HL26CP009098-BRTC07...');
        await dbRun("DELETE FROM stock_order_items WHERE order_id = ?", [order.id]);
        for (const it of correctItems) {
            await dbRun(`INSERT INTO stock_order_items (
                order_id, sku, description, qty_ordered, qty_shipped, qty_backorder, unit_price_fob, total_price_fob, status, notes, created_at
            ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'SHIPPED', ?, ?)`, [
                order.id, it.sku, it.desc, it.qty, it.qty, it.price, (it.qty * it.price), it.notes || '', new Date().toISOString()
            ]);
        }
        await dbRun("UPDATE stock_orders SET total_fob_value = 72008.23, invoice_date = '2026-10-17' WHERE id = ?", [order.id]);
        await refreshOrderPaymentDates(order.id);
        console.log('[SUPPLY CHAIN AUTO-FIX] Ordem HL26CP009098-BRTC07 atualizada com sucesso com 13 itens / 282 peças (US$ 72.008,23)!');
    } catch (err) {
        console.error('[SUPPLY CHAIN AUTO-FIX HL009098 ERROR]', err.message);
    }
}

function restrictToSupplyChain(req, res, next) {
    const role = req.user ? req.user.role : null;
    const username = req.user ? req.user.username.toLowerCase() : '';
    if (role === 'ALL' || role === 'GERENTE' || role === 'COMPRAS' || role === 'DIRETOR' || role === 'ENGENHARIA' || role === 'VENDAS' || role === 'TECNICO' || username === 'gilson' || username === 'gilson@tecfag.com.br' || username === 'adm@tecfag.com.br' || username === 'jhenifer' || username === 'willian' || username === 'operacional@valempack.com.br' || username === 'operaciona@valempack.com.br' || username === 'marcio' || username === 'almoxarifado2@tecfag.com.br' || username === 'almoxarifado2') {
        return next();
    }
    return res.status(403).json({ error: 'Acesso negado: Módulo exclusivo para Gilson, Diretoria, Gerência e Compras/Importação.' });
}

function calculateOrderDates(orderData, supplier) {
    const fabDays = supplier ? (parseInt(supplier.lead_time_fabrication_days) || 40) : 40;
    const seaDays = supplier ? (parseInt(supplier.lead_time_sea_days) || 35) : 35;
    const portDays = supplier ? (parseInt(supplier.lead_time_port_days) || 15) : 15;
    const whDays = supplier ? (parseInt(supplier.lead_time_warehouse_days) || 3) : 3;

    let invoiceDate = orderData.invoice_date ? new Date(orderData.invoice_date) : new Date();
    if (isNaN(invoiceDate.getTime())) invoiceDate = new Date();

    const addDays = (d, days) => {
        const res = new Date(d);
        res.setDate(res.getDate() + days);
        return res.toISOString().split('T')[0];
    };

    const fabStart = orderData.fabrication_start_date || invoiceDate.toISOString().split('T')[0];
    const fabEnd = orderData.fabrication_end_date || addDays(new Date(fabStart), fabDays);
    const etd = orderData.etd_date || addDays(new Date(fabEnd), 3);
    const etaPort = orderData.eta_port_date || (orderData.bl_date ? addDays(new Date(orderData.bl_date), seaDays) : addDays(new Date(etd), seaDays));
    const etaWh = orderData.eta_warehouse_date || addDays(new Date(etaPort), portDays + whDays);

    return {
        fabrication_start_date: fabStart,
        fabrication_end_date: fabEnd,
        etd_date: etd,
        eta_port_date: etaPort,
        eta_warehouse_date: etaWh
    };
}

function getPaymentTermsDefaultDesc(termsType) {
    switch (termsType) {
        case '25_25_30_20_BL':
            return '25% Sinal Proforma + 25% B/L + 30% (60d B/L) + 20% (90d B/L)';
        case '120_DAYS_BL':
            return '100% em 120 dias direto após embarque/B/L';
        case '30_70_90D_BL':
            return '30% Sinal na Proforma e 70% em 90 dias após B/L';
        case '30_70_BL_COPY':
            return '30% Sinal na Proforma e 70% contra cópia do B/L';
        case '100_ADVANCE':
            return '100% Antecipado na Proforma Invoice';
        default:
            return '';
    }
}

async function findMatchingStockSupplier(rawSupplierName) {
    if (!rawSupplierName || typeof rawSupplierName !== 'string') return null;
    const clean = rawSupplierName.trim().toLowerCase();
    if (!clean || clean === 'fornecedor internacional') return null;
    const suppliers = await dbAll('SELECT * FROM stock_suppliers');
    for (const s of (suppliers || [])) {
        const sName = (s.name || '').trim().toLowerCase();
        if (sName && (sName === clean || sName.includes(clean) || clean.includes(sName))) {
            return s;
        }
        if (s.aliases) {
            const aliasTokens = String(s.aliases).split('|').map(a => a.trim().toLowerCase()).filter(a => a.length >= 3);
            if (aliasTokens.some(alias => clean === alias || (alias.length >= 5 && clean.includes(alias)))) {
                return s;
            }
        }
    }
    return null;
}

function calculatePaymentInstallments(order, supplier) {
    const isProjectOrder = Boolean(
        order.project_code ||
        order.is_project ||
        (Array.isArray(order.items) && order.items.some(it => it && it.project_code))
    );
    const defaultSuppTerms = supplier
        ? ((isProjectOrder && supplier.project_payment_terms_type) ? supplier.project_payment_terms_type : supplier.payment_terms_type)
        : '120_DAYS_BL';
    const paymentTerms = order.payment_terms_type || defaultSuppTerms || '120_DAYS_BL';
    const total = parseFloat(order.total_fob_value) || 0;
    const currency = order.currency || 'USD';
    const invoiceDateStr = order.invoice_date || new Date().toISOString().split('T')[0];
    const blDateStr = order.bl_date || order.etd_date || order.fabrication_end_date || invoiceDateStr;

    const addDays = (dateStr, days) => {
        let d = new Date((dateStr || invoiceDateStr).includes('T') ? dateStr : `${dateStr}T12:00:00Z`);
        if (isNaN(d.getTime())) d = new Date();
        d.setUTCDate(d.getUTCDate() + days);
        return d.toISOString().split('T')[0];
    };

    const installments = [];

    if (paymentTerms === '25_25_30_20_BL') {
        const fabLeadDays = (supplier && parseInt(supplier.lead_time_fabrication_days, 10) > 0)
            ? parseInt(supplier.lead_time_fabrication_days, 10)
            : 30;
        const blBaseForProject = order.bl_date || order.etd_date || order.fabrication_end_date || addDays(invoiceDateStr, fabLeadDays);
        const p1 = Math.round(total * 0.25 * 100) / 100;
        const p2 = Math.round(total * 0.25 * 100) / 100;
        const p3 = Math.round(total * 0.30 * 100) / 100;
        const p4 = Math.round((total - p1 - p2 - p3) * 100) / 100;

        installments.push({
            installment_number: 1,
            description: '25% Sinal na Proforma / Início Fabricação',
            percentage: 25,
            amount_currency: p1,
            currency: currency,
            due_date: invoiceDateStr,
            status: 'PENDING'
        });
        installments.push({
            installment_number: 2,
            description: '25% Saldo contra cópia do B/L',
            percentage: 25,
            amount_currency: p2,
            currency: currency,
            due_date: blBaseForProject,
            status: 'PENDING'
        });
        installments.push({
            installment_number: 3,
            description: '30% Saldo - 60 dias após data do B/L',
            percentage: 30,
            amount_currency: p3,
            currency: currency,
            due_date: addDays(blBaseForProject, 60),
            status: 'PENDING'
        });
        installments.push({
            installment_number: 4,
            description: '20% Saldo - 90 dias após data do B/L',
            percentage: 20,
            amount_currency: p4,
            currency: currency,
            due_date: addDays(blBaseForProject, 90),
            status: 'PENDING'
        });
    } else if (paymentTerms === '120_DAYS_BL') {
        installments.push({
            installment_number: 1,
            description: '100% Saldo - 120 dias direto após embarque/B/L',
            percentage: 100,
            amount_currency: total,
            currency: currency,
            due_date: addDays(blDateStr, 120),
            status: 'PENDING'
        });
    } else if (paymentTerms === '30_70_90D_BL') {
        const p1 = Math.round(total * 0.30 * 100) / 100;
        const p2 = Math.round((total - p1) * 100) / 100;
        installments.push({
            installment_number: 1,
            description: '30% Sinal na Proforma / Início de Produção',
            percentage: 30,
            amount_currency: p1,
            currency: currency,
            due_date: addDays(invoiceDateStr, 3),
            status: 'PENDING'
        });
        installments.push({
            installment_number: 2,
            description: '70% Saldo - 90 dias após emissão do B/L',
            percentage: 70,
            amount_currency: p2,
            currency: currency,
            due_date: addDays(blDateStr, 90),
            status: 'PENDING'
        });
    } else if (paymentTerms === '30_70_BL_COPY') {
        const p1 = Math.round(total * 0.30 * 100) / 100;
        const p2 = Math.round((total - p1) * 100) / 100;
        installments.push({
            installment_number: 1,
            description: '30% Sinal na Proforma / Início de Produção',
            percentage: 30,
            amount_currency: p1,
            currency: currency,
            due_date: addDays(invoiceDateStr, 3),
            status: 'PENDING'
        });
        installments.push({
            installment_number: 2,
            description: '70% Saldo - Contra cópia do B/L (Liberação Telex)',
            percentage: 70,
            amount_currency: p2,
            currency: currency,
            due_date: addDays(blDateStr, 3),
            status: 'PENDING'
        });
    } else if (paymentTerms === '100_ADVANCE') {
        installments.push({
            installment_number: 1,
            description: '100% Antecipado na Proforma Invoice',
            percentage: 100,
            amount_currency: total,
            currency: currency,
            due_date: addDays(invoiceDateStr, 3),
            status: 'PENDING'
        });
    } else {
        installments.push({
            installment_number: 1,
            description: order.payment_terms_desc || '100% Pagamento Conforme Acordo',
            percentage: 100,
            amount_currency: total,
            currency: currency,
            due_date: addDays(blDateStr, 30),
            status: 'PENDING'
        });
    }

    return installments;
}

async function refreshOrderPaymentDates(orderId) {
    const order = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderId]);
    if (!order) return;
    
    // Se a ordem tem parcelas personalizadas (CUSTOM) ou condição customizada, NUNCA recalcular nem sobrescrever
    if (order.payment_terms_type === 'CUSTOM') return;

    const existingPayments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [orderId]);
    const supplier = order.supplier_id ? await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [order.supplier_id]) : null;

    // Para a condição padrão de projetos Brother (25_25_30_20_BL), quando a data real de B/L ou ETD for preenchida,
    // atualizar automaticamente apenas os vencimentos das parcelas PENDENTES vinculadas ao B/L (#2 B/L, #3 +60d, #4 +90d), preservando #1 e parcelas PAGAS
    if (order.payment_terms_type === '25_25_30_20_BL' && existingPayments.length === 4) {
        if (order.bl_date || order.etd_date) {
            const expected = calculatePaymentInstallments(order, supplier);
            for (const exp of expected) {
                if (exp.installment_number >= 2) {
                    const current = existingPayments.find(p => p.installment_number === exp.installment_number);
                    if (current && current.status !== 'PAID' && !current.swift_file_path) {
                        await dbRun('UPDATE stock_order_payments SET due_date = ? WHERE id = ?', [
                            exp.due_date, current.id
                        ]);
                    }
                }
            }
        }
        return;
    }

    // Se já existem múltiplas parcelas configuradas (ex: 25/25/50 ou 30/70), preservar integralmente
    if (existingPayments.length > 1) return;
    
    if (existingPayments.length === 0) {
        const newPayments = calculatePaymentInstallments(order, supplier);
        for (const p of newPayments) {
            await dbRun(`INSERT INTO stock_order_payments (
                order_id, installment_number, description, percentage, amount_currency, currency, due_date, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
                orderId, p.installment_number, p.description, p.percentage, p.amount_currency, p.currency, p.due_date, p.status, new Date().toISOString()
            ]);
        }
    } else {
        const expected = calculatePaymentInstallments(order, supplier);
        const onlyP = existingPayments[0];
        if (expected.length > 1 && onlyP && onlyP.status !== 'PAID' && !onlyP.swift_file_path) {
            await dbRun('DELETE FROM stock_order_payments WHERE order_id = ?', [orderId]);
            const nowIso = new Date().toISOString();
            for (const p of expected) {
                await dbRun(`INSERT INTO stock_order_payments (
                    order_id, installment_number, description, percentage, amount_currency, currency, due_date, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
                    orderId, p.installment_number, p.description, p.percentage, p.amount_currency, p.currency, p.due_date, p.status, nowIso
                ]);
            }
        } else {
            for (const exp of expected) {
                const current = existingPayments.find(p => p.installment_number === exp.installment_number);
                if (current && current.status !== 'PAID') {
                    // Atualiza APENAS a data de vencimento se aplicável, preservando a integridade de valores e descrições
                    await dbRun('UPDATE stock_order_payments SET due_date = ? WHERE id = ?', [
                        exp.due_date, current.id
                    ]);
                }
            }
        }
    }
}

async function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    let token = authHeader && authHeader.split(' ')[1];
    if (!token) {
        token = req.headers['x-access-token'] || req.query.token;
    }

    if (!token) {
        return res.status(401).json({ error: 'Acesso negado: Token de sessão não fornecido.' });
    }

    try {
        const session = await dbGet('SELECT * FROM sessions WHERE token = ?', [token]);
        if (!session) {
            return res.status(401).json({ error: 'Sessão inválida ou expirada. Faça login novamente.', code: 'SESSION_EXPIRED' });
        }

        const now = new Date();
        const expiresAt = new Date(session.expires_at);

        if (expiresAt < now) {
            await dbRun('DELETE FROM sessions WHERE token = ?', [token]);
            return res.status(401).json({ error: 'Sessão expirada. Faça login novamente.', code: 'SESSION_EXPIRED' });
        }

        // Sliding session extension: renova se expirar em menos de 15 dias
        if ((expiresAt.getTime() - now.getTime()) < 15 * 24 * 60 * 60 * 1000) {
            const newExpiry = new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000).toISOString();
            await dbRun('UPDATE sessions SET expires_at = ? WHERE token = ?', [newExpiry, token]).catch(() => {});
        }

        const user = await dbGet('SELECT username, role, phone, must_change_password FROM users WHERE username = ?', [session.username]);
        if (!user) {
            return res.status(403).json({ error: 'Usuário não existe.' });
        }

        if (user.must_change_password === 1 && req.path !== '/api/auth/change-password' && req.path !== '/api/auth/logout') {
            return res.status(403).json({ error: 'FORCE_PASSWORD_CHANGE', message: 'Alteração de senha obrigatória.' });
        }

        req.user = user;
        next();
    } catch (err) {
        res.status(500).json({ error: 'Erro interno de autenticação: ' + err.message });
    }
}

// Configuração do Multer para upload de arquivos
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, UPLOADS_DIR);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, uniqueSuffix + path.extname(file.originalname));
    }
});
const upload = multer({ 
    storage: storage,
    limits: { fileSize: 100 * 1024 * 1024 } // 100MB
});

// Middlewares
app.use(cors());
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ limit: '100mb', extended: true }));

// ==========================================
// ROTAS DE AUTENTICAÇÃO
// ==========================================

// POST /api/auth/login - Autentica usuário e cria sessão
app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ error: 'Usuário e senha são obrigatórios.' });
    }

    try {
        let cleanUser = username.toLowerCase().trim();
        const aliasMap = {
            'diana': 'vendas',
            'alex': 'vendas1',
            'jhordan': 'vendas2',
            'nardeli': 'vendas3',
            'lucas': 'vendas4',
            'patricia': 'vendas6',
            'patrícia': 'vendas6',
            'contato@tecfag.com.br': 'vendas6',
            'vendas6@tecfag.com.br': 'vendas6',
            'guilherme': 'vendas18@tecfag.com.br',
            'bertola': 'vendas18@tecfag.com.br',
            'raiane': 'assistencia@tecfag.com.br',
            'raiane.aguiar': 'assistencia@tecfag.com.br',
            'assistencia': 'assistencia@tecfag.com.br',
            'mariavitoria': 'assistencia4@tecfag.com.br',
            'maria.vitoria': 'assistencia4@tecfag.com.br',
            'vitoria': 'assistencia4@tecfag.com.br',
            'assistencia4': 'assistencia4@tecfag.com.br',
            'keicy': 'vendas21@tecfag.com.br',
            'keicy.cardoso': 'vendas21@tecfag.com.br',
            'vendas21': 'vendas21@tecfag.com.br',
            'matheus': 'assistencia7@tecfag.com.br',
            'matheus.henrique': 'assistencia7@tecfag.com.br',
            'assistencia7': 'assistencia7@tecfag.com.br',
            'lerlayne': 'jerlayne',
            'rh@tecfag.com.br': 'jerlayne',
            'willian.santos': 'willian',
            'operacional@valempack.com.br': 'willian',
            'operaciona@valempack.com.br': 'willian',
            'marcio.floriano': 'marcio',
            'márcio': 'marcio',
            'almoxarifado2@tecfag.com.br': 'marcio',
            'almoxarifado2': 'marcio',
            'joao': 'joao.lanza',
            'joão': 'joao.lanza',
            'fernanda': 'financeiro3@tecfag.com.br',
            'fernanda.cristina': 'financeiro3@tecfag.com.br',
            'financeiro3': 'financeiro3@tecfag.com.br'
        };
        if (aliasMap[cleanUser]) {
            cleanUser = aliasMap[cleanUser];
        }

        const user = await dbGet(
            'SELECT * FROM users WHERE username = ? OR email = ? COLLATE NOCASE ORDER BY CASE WHEN LOWER(username) = LOWER(?) THEN 0 ELSE 1 END',
            [cleanUser, cleanUser, cleanUser]
        );
        if (!user) {
            return res.status(400).json({ error: 'Usuário ou senha incorretos.' });
        }

        const { hash } = hashPassword(password, user.salt);
        if (hash !== user.password_hash) {
            return res.status(400).json({ error: 'Usuário ou senha incorretos.' });
        }

        const token = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + 60); // 60 dias de validade contínua para rotina de trabalho

        await dbRun('INSERT INTO sessions (token, username, expires_at) VALUES (?, ?, ?)', [
            token,
            user.username,
            expiresAt.toISOString()
        ]);

        res.json({
            success: true,
            token,
            requirePasswordChange: user.must_change_password === 1,
            user: {
                username: user.username,
                role: user.role
            }
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao fazer login: ' + err.message });
    }
});

// POST /api/auth/forgot-password - Gera uma senha temporária limpa e envia por e-mail
app.post('/api/auth/forgot-password', async (req, res) => {
    const { username } = req.body;
    if (!username) {
        return res.status(400).json({ error: 'O nome de usuário é obrigatório.' });
    }

    try {
        let cleanUser = username.toLowerCase().trim();
        if (cleanUser === 'operacional@valempack.com.br' || cleanUser === 'operaciona@valempack.com.br' || cleanUser === 'willian.santos') {
            cleanUser = 'willian';
        } else if (cleanUser === 'almoxarifado2@tecfag.com.br' || cleanUser === 'almoxarifado2' || cleanUser === 'marcio.floriano' || cleanUser === 'márcio') {
            cleanUser = 'marcio';
        } else if (cleanUser === 'patricia' || cleanUser === 'patrícia' || cleanUser === 'contato@tecfag.com.br' || cleanUser === 'vendas6@tecfag.com.br') {
            cleanUser = 'vendas6';
        } else if (cleanUser === 'joao' || cleanUser === 'joão') {
            cleanUser = 'joao.lanza';
        }
        const user = await dbGet('SELECT * FROM users WHERE username = ? OR email = ?', [cleanUser, cleanUser]);
        if (!user) {
            return res.status(400).json({ error: 'Usuário não encontrado.' });
        }

        const email = getUserEmail(user.username);
        if (!email) {
            return res.status(400).json({ error: 'Nenhum e-mail de contato cadastrado para este usuário. Por favor, contate o administrador.' });
        }

        // Se não há dados do SMTP no .env, não é possível enviar a senha
        if (!process.env.SMTP_HOST || process.env.SMTP_HOST === 'smtp.exemplo.com') {
            return res.status(500).json({ error: 'O servidor de envio de e-mails não está configurado. Contate o administrador.' });
        }

        // Gerar senha temporária limpa de 8 caracteres (sem O, 0, l, 1, I, i)
        const chars = 'abcdefghjkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let tempPassword = '';
        for (let i = 0; i < 8; i++) {
            tempPassword += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        
        const { salt, hash } = hashPassword(tempPassword);

        // Atualiza a senha do usuário e define a flag de mudança obrigatória de senha
        await dbRun('UPDATE users SET password_hash = ?, salt = ?, must_change_password = 1 WHERE username = ?', [
            hash,
            salt,
            user.username
        ]);

        // Envia o e-mail
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT) || 587,
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            },
            tls: {
                rejectUnauthorized: false
            }
        });

        const subject = `🔑 MRP II: Sua nova senha temporária`;
        const htmlBody = `
            <div style="font-family: 'Segoe UI', Arial, sans-serif; padding: 25px; background-color: #f4f6f9; color: #333; line-height: 1.6;">
                <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; border: 1px solid #e1e8ed; overflow: hidden; box-shadow: 0 4px 10px rgba(0,0,0,0.05);">
                    <div style="background: linear-gradient(135deg, #0ea5e9, #a855f7); padding: 20px; text-align: center; color: white;">
                        <h2 style="margin: 0; font-size: 1.4rem;">Recuperação de Acesso</h2>
                        <p style="margin: 5px 0 0 0; font-size: 0.85rem; opacity: 0.9;">Tecfag MRP II</p>
                    </div>
                    <div style="padding: 25px;">
                        <p>Olá <strong>${user.username}</strong>,</p>
                        <p>Recebemos uma solicitação de recuperação de senha para a sua conta. Uma nova senha temporária foi gerada automaticamente:</p>
                        <div style="background-color: #f1f5f9; border: 1px dashed #cbd5e1; border-radius: 8px; padding: 15px; text-align: center; margin: 20px 0; font-size: 1.4rem; font-family: monospace; font-weight: bold; letter-spacing: 2px; color: #0f172a;">
                            ${tempPassword}
                        </div>
                        <p style="color: #e11d48; font-size: 0.82rem; font-weight: bold;">Por motivos de segurança, você será obrigado a definir uma nova senha definitiva no seu próximo acesso.</p>
                        <p>Se você não solicitou essa alteração, nenhuma ação é necessária.</p>
                    </div>
                </div>
            </div>
        `;

        await transporter.sendMail({
            from: `"Tecfag MRP II" <${process.env.SMTP_USER}>`,
            to: email,
            subject,
            html: htmlBody
        });

        res.json({ success: true, message: `Uma nova senha temporária foi enviada para o e-mail: ${email.replace(/(.{3})(.*)(@.*)/, '$1***$3')}` });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao processar recuperação de senha: ' + err.message });
    }
});

// POST /api/auth/change-password - Altera a senha do usuário logado
app.post('/api/auth/change-password', authenticateToken, async (req, res) => {
    const { newPassword } = req.body;
    if (!newPassword || newPassword.length < 6) {
        return res.status(400).json({ error: 'A nova senha deve ter pelo menos 6 caracteres.' });
    }

    try {
        const { salt, hash } = hashPassword(newPassword);
        await dbRun('UPDATE users SET password_hash = ?, salt = ?, must_change_password = 0 WHERE username = ?', [
            hash,
            salt,
            req.user.username
        ]);
        res.json({ success: true, message: 'Senha alterada com sucesso!' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao alterar a senha: ' + err.message });
    }
});

// POST /api/auth/logout - Deleta sessão ativa
app.post('/api/auth/logout', async (req, res) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (token) {
        try {
            await dbRun('DELETE FROM sessions WHERE token = ?', [token]);
        } catch (e) {}
    }
    res.json({ success: true, message: 'Desconectado com sucesso.' });
});

// GET /api/auth/me - Dados do usuário logado
app.get('/api/auth/me', authenticateToken, (req, res) => {
    res.json({
        success: true,
        user: req.user
    });
});


// PUT /api/auth/profile - Altera a senha e/ou número de WhatsApp do usuário autenticado
app.put('/api/auth/profile', authenticateToken, async (req, res) => {
    const { currentPassword, newPassword, phone } = req.body;
    const username = req.user.username;

    try {
        const user = await dbGet('SELECT * FROM users WHERE username = ?', [username]);
        if (!user) {
            return res.status(404).json({ error: 'Usuário não encontrado.' });
        }

        // Se estiver tentando alterar a senha
        if (newPassword && newPassword.trim() !== '') {
            if (!currentPassword) {
                return res.status(400).json({ error: 'A senha atual é obrigatória para definir uma nova senha.' });
            }
            const { hash } = hashPassword(currentPassword, user.salt);
            if (hash !== user.password_hash) {
                return res.status(400).json({ error: 'Senha atual incorreta.' });
            }
            const { salt: newSalt, hash: newHash } = hashPassword(newPassword);
            await dbRun('UPDATE users SET password_hash = ?, salt = ?, phone = ? WHERE username = ?', [
                newHash,
                newSalt,
                phone || null,
                username
            ]);
        } else {
            // Apenas atualiza o telefone
            await dbRun('UPDATE users SET phone = ? WHERE username = ?', [
                phone || null,
                username
            ]);
        }

        res.json({ success: true, message: 'Perfil atualizado com sucesso!' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao atualizar perfil: ' + err.message });
    }
});

// GET /api/config/gemini - Retorna o status de configuração da chave do Gemini
app.get('/api/config/gemini', authenticateToken, (req, res) => {
    const key = process.env.GEMINI_API_KEY || '';
    const masked = key ? (key.substring(0, 6) + '...' + key.substring(key.length - 4)) : '';
    res.json({
        success: true,
        configured: !!key,
        apiKeyMasked: masked
    });
});

// PUT /api/config/gemini - Salva a chave do Gemini no .env e atualiza em memória
app.put('/api/config/gemini', authenticateToken, async (req, res) => {
    const { apiKey } = req.body;
    if (typeof apiKey !== 'string') {
        return res.status(400).json({ error: 'Chave de API inválida.' });
    }

    try {
        const fs = require('fs');
        const path = require('path');
        const envPath = path.join(__dirname, '.env');
        let envContent = '';
        if (fs.existsSync(envPath)) {
            envContent = fs.readFileSync(envPath, 'utf8');
        }

        const trimmedKey = apiKey.trim();
        const regex = /^GEMINI_API_KEY=(.*)$/m;
        if (regex.test(envContent)) {
            envContent = envContent.replace(regex, `GEMINI_API_KEY=${trimmedKey}`);
        } else {
            envContent = envContent.trim() + `\nGEMINI_API_KEY=${trimmedKey}\n`;
        }

        fs.writeFileSync(envPath, envContent, 'utf8');
        process.env.GEMINI_API_KEY = trimmedKey;

        const masked = trimmedKey ? (trimmedKey.substring(0, 6) + '...' + trimmedKey.substring(trimmedKey.length - 4)) : '';
        res.json({
            success: true,
            message: 'Chave do Gemini configurada com sucesso!',
            configured: !!trimmedKey,
            apiKeyMasked: masked
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao salvar configuração no servidor: ' + err.message });
    }
});

// GET /api/users/:username/phone - Retorna o telefone de um usuário específico
app.get('/api/users/:username/phone', authenticateToken, async (req, res) => {
    try {
        const uName = (req.params.username || '').trim();
        let user = await dbGet('SELECT phone FROM users WHERE username = ? COLLATE NOCASE', [uName]);
        if (!user) {
            const aliasMap = {
                'diana': 'vendas',
                'alex': 'vendas1',
                'jhordan': 'vendas2',
                'nardeli': 'vendas3',
                'lucas': 'vendas4',
                'patricia': 'vendas6',
                'patrícia': 'vendas6',
                'contato@tecfag.com.br': 'vendas6',
                'vendas6@tecfag.com.br': 'vendas6'
            };
            const mapped = aliasMap[uName.toLowerCase()];
            if (mapped) {
                user = await dbGet('SELECT phone FROM users WHERE username = ? COLLATE NOCASE', [mapped]);
            }
        }
        if (!user) {
            return res.status(404).json({ error: 'Usuário não encontrado.' });
        }
        res.json({ success: true, phone: user.phone || null });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao buscar telefone: ' + err.message });
    }
});

// Proteger endpoints de projetos, logs e anexos
app.use('/api/projects', authenticateToken);
app.use('/api/logs', authenticateToken);
app.use('/api/attachments', authenticateToken);

// Rotas estáticas para downloads físicos (busca no disco persistente e pasta local)
if (process.env.DATABASE_PATH) {
    const persistentUploads = path.join(DB_DIR, 'uploads');
    if (persistentUploads !== UPLOADS_DIR && fs.existsSync(persistentUploads)) {
        app.use('/uploads', express.static(persistentUploads));
    }
}
app.use('/uploads', express.static(UPLOADS_DIR));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Fallback inteligente com AUTOCURA: se o arquivo físico não estiver no disco, busca no backup do banco de dados SQLite
app.get('/uploads/:filename', async (req, res) => {
    const filename = req.params.filename;
    const candidateDirs = [
        UPLOADS_DIR,
        process.env.DATABASE_PATH ? path.join(DB_DIR, 'uploads') : null,
        path.join(__dirname, 'uploads'),
        '/data/uploads',
        path.join(DB_DIR, 'uploads')
    ].filter(Boolean);

    for (const dir of candidateDirs) {
        try {
            const p = path.join(dir, filename);
            if (fs.existsSync(p) && fs.statSync(p).isFile()) {
                return res.sendFile(p);
            }
        } catch (e) {}
    }

    // MECANISMO DE AUTOCURA: Buscar cópia redundante no banco de dados SQLite
    try {
        const backup = await dbGet('SELECT mime_type, file_data, original_name FROM attachment_backups WHERE filename = ?', [filename]);
        if (backup && backup.file_data) {
            const buffer = Buffer.from(backup.file_data, 'base64');
            // Tentar restaurar o arquivo físico no disco persistente para acelerar acessos futuros
            try {
                const restoreTarget = path.join(UPLOADS_DIR, filename);
                fs.writeFileSync(restoreTarget, buffer);
                console.log(`[AUTOCURA] Arquivo ${filename} restaurado fisicamente no disco a partir do banco de dados SQLite!`);
            } catch (writeErr) {
                console.warn(`[AUTOCURA] Não foi possível regravar fisicamente no disco, entregando direto da memória:`, writeErr.message);
            }
            if (backup.mime_type) {
                res.type(backup.mime_type);
            }
            res.set('Cache-Control', 'public, max-age=86400');
            return res.send(buffer);
        }
    } catch (dbErr) {
        console.error('[AUTOCURA ERROR]', dbErr.message);
    }

    res.status(404).send(`
        <!DOCTYPE html>
        <html>
        <head><meta charset="utf-8"><title>Arquivo não encontrado - MRP Tecfag</title></head>
        <body style="font-family: sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 20px; box-sizing: border-box;">
            <div style="background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 30px; max-width: 500px; text-align: center; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
                <div style="font-size: 3rem; margin-bottom: 10px;">⚠️</div>
                <h2 style="color: #ef4444; margin-top: 0;">Arquivo não encontrado no servidor</h2>
                <p style="color: #94a3b8; font-size: 0.9rem; line-height: 1.5;">O arquivo <code>${req.params.filename}</code> não existe no disco persistente. Ele pode ter sido salvo em um ciclo anterior ao disco persistente.</p>
                <p style="color: #38bdf8; font-size: 0.85rem;"><strong>Solução:</strong> Reenvie o arquivo diretamente no card do projeto dentro do MRP para salvá-lo de forma permanente.</p>
                <button onclick="window.close()" style="background: #0ea5e9; border: none; color: white; padding: 10px 20px; border-radius: 6px; font-weight: bold; cursor: pointer; margin-top: 15px;">Fechar Janela</button>
            </div>
        </body>
        </html>
    `);
});

// Servir o Frontend index.html na raiz sempre sem cache de navegador
app.get(['/', '/index.html'], (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.sendFile(path.join(__dirname, 'index.html'));
});
app.use(express.static(path.join(__dirname), { index: false }));

// Mapeamento de usuários para e-mails institucionais correspondentes
function getUserEmail(username) {
    if (!username) return null;
    const u = username.toLowerCase().trim();
    if (u.includes('@')) {
        if (u === 'operaciona@valempack.com.br') return 'operacional@valempack.com.br';
        if (u === 'vendas6@tecfag.com.br') return 'contato@tecfag.com.br';
        return u;
    }
    if (u === 'vendas' || u === 'diana') return 'vendas14@tecfag.com.br';
    if (u === 'vendas1' || u === 'alex') return 'vendas21@tecfag.com.br';
    if (u === 'vendas2' || u === 'jhordan') return 'vendas4@tecfag.com.br';
    if (u === 'vendas3' || u === 'nardeli') return 'vendas17@tecfag.com.br';
    if (u === 'vendas4' || u === 'lucas' || u === 'lucas rosenvaldo') return 'vendas19@tecfag.com.br';
    if (u === 'vendas6' || u === 'patricia' || u === 'patrícia') return 'contato@tecfag.com.br';
    if (u === 'vendas18' || u === 'guilherme') return 'vendas18@tecfag.com.br';
    if (u === 'adriano' || u === 'adriano ordonho') return 'vendas20@tecfag.com.br';
    if (u === 'beatriz' || u === 'beatriz ribeiro') return 'vendas7@tecfag.com.br';
    if (u === 'denis' || u === 'denis menezes') return 'vendas1@tecfag.com.br';
    if (u === 'denise' || u === 'denise gomes') return 'vendas16@tecfag.com.br';
    if (u === 'evelyn' || u === 'evelyn silveira') return 'vendas22@tecfag.com.br';
    if (u === 'keicy' || u === 'keicy cardoso') return 'vendas21@tecfag.com.br';
    if (u === 'melissa' || u === 'melissa gomes') return 'vendas3@tecfag.com.br';
    if (u === 'pamela' || u === 'pamela titato') return 'vendas8@tecfag.com.br';
    if (u === 'victor' || u === 'victor goes') return 'vendas12@tecfag.com.br';
    if (u === 'deborah' || u === 'déborah' || u === 'deborah rayane' || u === 'déborah rayane') return 'vendas15@tecfag.com.br';
    if (u === 'vinicius' || u === 'vinicius vidotti' || u === 'gerente_comercial' || u === 'comercial') return 'vendas9@tecfag.com.br';
    if (u === 'suporte2') return 'suporte2@tecfag.com.br';
    if (u === 'heilio') return 'assistencia6@tecfag.com.br';
    if (u === 'jhenifer') return 'adm@tecfag.com.br';
    if (u === 'willian') return 'operacional@valempack.com.br';
    if (u === 'marcio' || u === 'márcio' || u === 'marcio.floriano' || u === 'almoxarifado2') return 'almoxarifado2@tecfag.com.br';
    if (u === 'gilson') return 'gilson@tecfag.com.br';
    if (u === 'fernando') return 'projetos@grupo.tecfag.com.br';
    if (u === 'admin') return process.env.EMAIL_GERENTE || 'projetos@grupo.tecfag.com.br';
    if (u === 'gerente') return process.env.EMAIL_GERENTE || 'projetos@grupo.tecfag.com.br';
    if (u === 'joao.lanza') return 'projetos@grupo.tecfag.com.br';
    return null;
}

// Configuração e envio de e-mails via Nodemailer (SMTP)
async function sendPhaseChangeEmail(project, oldFase, newFase) {
    // Se não há dados do SMTP no .env, ignorar silenciosamente
    if (!process.env.SMTP_HOST || process.env.SMTP_HOST === 'smtp.exemplo.com') {
        console.log(`[E-mail Notificação] SMTP não configurado. Transição de fase no projeto ${project.code} não enviada.`);
        return;
    }

    const faseNomes = {
        1: 'Fase 1: Engenharia de Aplicação & Escopo',
        2: 'Fase 2: Comercial & Contrato',
        3: 'Fase 3: Proforma, Câmbio & Pagamento Inicial',
        4: 'Fase 4: Compras, Produção & Embarque',
        5: 'Fase 5: Transporte Marítimo & Nacionalização',
        6: 'Fase 6: Oficina, Instalação, Setup & SAT',
        7: 'Fase 7: Concluído ("Joinha" SAT assinado)',
        8: 'Fase 8: Cancelado / Perdido'
    };

    const destMap = {
        1: process.env.EMAIL_ENGENHARIA || 'assistencia@tecfag.com.br, projetos@grupo.tecfag.com.br',
        2: process.env.EMAIL_VENDAS || 'vendas14@tecfag.com.br, vendas20@tecfag.com.br, vendas21@tecfag.com.br, vendas4@tecfag.com.br, vendas17@tecfag.com.br, vendas19@tecfag.com.br',
        3: process.env.EMAIL_COMPRAS || 'gilson@tecfag.com.br',
        4: process.env.EMAIL_COMPRAS || 'gilson@tecfag.com.br',
        5: process.env.EMAIL_ESTOQUE || 'almoxarifado2@tecfag.com.br',
        6: process.env.EMAIL_TECNICO || 'assistencia@tecfag.com.br',
        7: process.env.EMAIL_GERENTE || 'projetos@grupo.tecfag.com.br',
        8: process.env.EMAIL_GERENTE || 'projetos@grupo.tecfag.com.br'
    };

    // Extrair o criador (vendedor) do card de dentro da estrutura do checklist
    let creatorUsername = null;
    try {
        const checklistObj = project.checklist ? (typeof project.checklist === 'string' ? JSON.parse(project.checklist) : project.checklist) : {};
        creatorUsername = checklistObj.diagnostico_user;
    } catch (e) {
        console.error('[E-mail Notificação] Erro ao extrair criador do card:', e.message);
    }

    // Criar um Set único para destinatários
    const recipients = new Set();

    // 1. Sempre enviar para Admin e Gerentes (Acesso Total / PM)
    const pmEmail = process.env.EMAIL_GERENTE || 'projetos@grupo.tecfag.com.br';
    if (pmEmail) {
        pmEmail.split(',').forEach(email => {
            const clean = email.trim();
            if (clean) recipients.add(clean);
        });
    }

    // 2. Adicionar o destinatário padrão da Fase Destino (exceto se for Fase 1 Vendas, onde não enviaremos a todos os vendedores)
    if (newFase !== 1) {
        const targetEmail = destMap[newFase];
        if (targetEmail) {
            targetEmail.split(',').forEach(email => {
                const clean = email.trim();
                if (clean) recipients.add(clean);
            });
        }
    }

    // 3. Adicionar especificamente o(s) e-mail(s) do(s) vendedor(es) vinculado(s) ao card
    const creatorEmail = getUserEmail(creatorUsername);
    if (creatorEmail) {
        recipients.add(creatorEmail);
    }
    try {
        const linkedSellers = project.sellers_json
            ? (typeof project.sellers_json === 'string' ? JSON.parse(project.sellers_json) : project.sellers_json)
            : [];
        if (Array.isArray(linkedSellers)) {
            linkedSellers.forEach(s => {
                if (s && s.email && s.email.includes('@')) {
                    recipients.add(s.email.trim().toLowerCase());
                }
            });
        }
    } catch (e) {}

    const destEmail = Array.from(recipients).join(', ');

    if (!destEmail) {
        console.log(`[E-mail Notificação] Nenhum destinatário resolvido para Fase ${newFase}.`);
        return;
    }

    try {
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT) || 587,
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            },
            tls: {
                rejectUnauthorized: false
            }
        });

        const subject = `📢 MRP II Alerta: Transição de Fase - Projeto ${project.code} (${project.client})`;
        
        const htmlBody = `
            <div style="font-family: 'Segoe UI', Arial, sans-serif; padding: 25px; background-color: #f4f6f9; color: #333; line-height: 1.6;">
                <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; border: 1px solid #e1e8ed; overflow: hidden; box-shadow: 0 4px 10px rgba(0,0,0,0.05);">
                    <div style="background: linear-gradient(135deg, #0ea5e9, #a855f7); padding: 20px; text-align: center; color: white;">
                        <h2 style="margin: 0; font-size: 1.4rem;">Notificação de Avanço de Etapa</h2>
                        <p style="margin: 5px 0 0 0; font-size: 0.85rem; opacity: 0.9;">Tecfag MRP II & Controle de Rastreabilidade</p>
                    </div>
                    
                    <div style="padding: 25px;">
                        <p style="font-size: 1rem; margin-top: 0;">Olá Equipe,</p>
                        <p>O projeto <strong>${project.code}</strong> para o cliente <strong>${project.client}</strong> foi atualizado e mudou de estágio operacional no fluxo corporativo:</p>
                        
                        <div style="background-color: #f8fafc; border-left: 4px solid #a855f7; padding: 15px; margin: 20px 0; border-radius: 4px;">
                            <span style="display: block; font-size: 0.8rem; text-transform: uppercase; color: #64748b; font-weight: 700;">Etapa Anterior</span>
                            <span style="display: block; font-size: 0.95rem; text-decoration: line-through; color: #94a3b8; margin-bottom: 10px;">${faseNomes[oldFase] || 'Não Iniciado'}</span>
                            
                            <span style="display: block; font-size: 0.8rem; text-transform: uppercase; color: #0ea5e9; font-weight: 700;">Nova Etapa Operacional</span>
                            <span style="display: block; font-size: 1.1rem; color: #0f172a; font-weight: bold;">${faseNomes[newFase]}</span>
                        </div>
                        
                        <h3 style="font-size: 1rem; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px; margin-top: 25px; color: #1e293b;">Resumo do Equipamento:</h3>
                        <table style="width: 100%; border-collapse: collapse; font-size: 0.9rem; margin-top: 10px;">
                            <tr>
                                <td style="padding: 6px 0; color: #64748b; font-weight: 600; width: 140px;">SKU Customizado:</td>
                                <td style="padding: 6px 0; color: #334155; font-family: monospace;">${project.sku}-PRJ-${project.code.replace(/-/g, '')}</td>
                            </tr>
                            <tr>
                                <td style="padding: 6px 0; color: #64748b; font-weight: 600;">Nº Série Físico:</td>
                                <td style="padding: 6px 0; color: #334155;">${project.serial || '-'}</td>
                            </tr>
                            <tr>
                                <td style="padding: 6px 0; color: #64748b; font-weight: 600;">Gerente (PM):</td>
                                <td style="padding: 6px 0; color: #334155;">${project.pm}</td>
                            </tr>
                            <tr>
                                <td style="padding: 6px 0; color: #64748b; font-weight: 600;">Técnico Alocado:</td>
                                <td style="padding: 6px 0; color: #334155;">${project.tech || 'Não Alocado'}</td>
                            </tr>
                        </table>

                        <div style="margin-top: 30px; text-align: center;">
                            <a href="${process.env.BASE_URL || 'https://tecfag-mrp.onrender.com/'}" style="background-color: #0ea5e9; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 0.9rem; display: inline-block; box-shadow: 0 4px 6px rgba(14, 165, 233, 0.2);">Acessar Dashboard MRP</a>
                        </div>
                    </div>
                    
                    <div style="background-color: #f1f5f9; padding: 15px; text-align: center; font-size: 0.75rem; color: #94a3b8; border-top: 1px solid #e2e8f0;">
                        Este e-mail é gerado de forma automática. Por favor, não responda diretamente.
                    </div>
                </div>
            </div>
        `;

        await transporter.sendMail({
            from: process.env.EMAIL_FROM || '"MRP Tecfag" <mrp@tecfag.com.br>',
            to: destEmail,
            cc: pmEmail !== destEmail ? pmEmail : undefined,
            subject: subject,
            html: htmlBody
        });

        console.log(`[E-mail Notificação] Notificação enviada para ${destEmail} com sucesso.`);
    } catch (err) {
        console.error('[E-mail Notificação] Falha ao enviar notificação de e-mail:', err.message);
    }
}

// ==========================================
// ENDPOINTS DA API DE PROJETOS
// GET /api/clients/search - Busca clientes cadastrados para autocomplete
app.get('/api/clients/search', async (req, res) => {
    const { q } = req.query;
    if (!q || q.trim().length < 2) {
        return res.json([]);
    }
    const term = `%${q.trim()}%`;
    try {
        const rows = await dbAll(`
            SELECT 
                razao AS client, 
                cnpj, 
                representante AS contact, 
                telefone AS contact_phone, 
                email AS contact_email, 
                segmento,
                dt_bloqueio,
                tipo_bloqueio,
                data_cadastro
            FROM erp_clients 
            WHERE razao LIKE ? OR cnpj LIKE ?
            LIMIT 15
        `, [term, term]);

        // Para cada cliente encontrado, verifica histórico de projetos no MRP
        for (let row of rows) {
            const project = await dbGet('SELECT code, lastUpdate, fase FROM projects WHERE cnpj = ? ORDER BY lastUpdate DESC LIMIT 1', [row.cnpj]);
            if (project) {
                row.last_project_code = project.code;
                row.last_project_date = project.lastUpdate;
                row.last_project_fase = project.fase;
            }
        }
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao buscar clientes: ' + err.message });
    }
});

// Rota de diagnóstico temporária para verificar clientes do ERP
app.get('/api/test-clients', async (req, res) => {
    try {
        const count = await dbGet("SELECT COUNT(*) as count FROM erp_clients");
        const sample = await dbAll("SELECT razao, cnpj FROM erp_clients LIMIT 5");
        res.json({ count: count ? count.count : 0, sample });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Rota de diagnóstico para verificar ordens de importação em produção

app.get('/api/admin/fix-hl009098', authenticateToken, async (req, res) => {
    try {
        await autoFixInvoiceHL26CP009098();
        res.json({ success: true, message: 'Ordem HL26CP009098 sincronizada com sucesso!' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/test-stock-orders', async (req, res) => {
    try {
        const orders = await dbAll("SELECT id, po_number, supplier_name, invoice_number, total_fob_value, stage, created_at FROM stock_orders ORDER BY id DESC");
        const items = await dbAll("SELECT * FROM stock_order_items ORDER BY id DESC");
        const recentProjects = await dbAll("SELECT code, client, project_name, sku FROM projects ORDER BY rowid DESC LIMIT 5");
        res.json({ orders, itemsCount: items.length, items, recentProjects });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Rotina de Alertas de Higiene por E-mail (SMTP)
async function sendAutoHygieneWarningEmails() {
    try {
        if (!process.env.SMTP_HOST || process.env.SMTP_HOST === 'smtp.exemplo.com') {
            console.log('[AUTO-HIGIENE ALERT EMAIL] SMTP não configurado. Alertas diários pulados.');
            return;
        }
        
        const now = new Date();
        const projects = await dbAll("SELECT code, client, pm, fase, crm_last_interaction_date, faseEntryDate, prazos, checklist FROM projects WHERE fase IN (1, 2)");
        
        const overdueByUser = {};
        
        for (const p of projects) {
            let checklistObj = {};
            try { checklistObj = p.checklist ? JSON.parse(p.checklist) : {}; } catch(e) {}
            
            const seller = checklistObj.diagnostico_user || p.pm || 'admin';
            const targetRecipient = (p.fase === 1) ? 'engenharia' : seller;
            
            let prazos = {};
            try { prazos = p.prazos ? JSON.parse(p.prazos) : {}; } catch(e) {}
            
            const phaseSlas = { 1: 5, 2: 10, 3: 3, 4: 50, 5: 40, 6: 10, 7: 5 };
            const defaultLimit = phaseSlas[p.fase] || 5;
            const limitDays = (prazos && prazos[`fase${p.fase}`] !== undefined) ? parseInt(prazos[`fase${p.fase}`]) : defaultLimit;
            
            const lastInteractionStr = p.crm_last_interaction_date || p.faseEntryDate;
            const lastInteractionDate = new Date(lastInteractionStr);
            const deadlineDate = new Date(lastInteractionDate.getTime() + limitDays * 24 * 60 * 60 * 1000);
            
            if (now >= deadlineDate) {
                const diffMs = now.getTime() - deadlineDate.getTime();
                const delayDays = Math.floor(diffMs / (24 * 60 * 60 * 1000));
                const daysToCancel = 20 - delayDays;
                
                if (!overdueByUser[targetRecipient]) {
                    overdueByUser[targetRecipient] = [];
                }
                overdueByUser[targetRecipient].push({
                    code: p.code,
                    client: p.client,
                    fase: p.fase,
                    faseName: (function(f) {
                        const m = {
                            1: '1. Viabilidade Técnica (Apenas Especiais)',
                            2: '2. Pedido Fechado (Venda Ganha no RD)',
                            3: '3. Proforma, Câmbio & PO Fornecedor',
                            4: '4. Fabricação Internacional & Embarque',
                            5: '5. Trânsito Marítimo & EADI Bauru',
                            6: '6. Oficina, Setup & Testes (FAT/SAT)',
                            7: '7. Faturamento, Entrega & Concluído'
                        };
                        return m[f] || ('Fase ' + f);
                    })(p.fase),
                    delayDays,
                    daysToCancel: daysToCancel > 0 ? daysToCancel : 0
                });
            }
        }
        
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT || '587'),
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });
        
        for (const [targetUser, list] of Object.entries(overdueByUser)) {
            if (list.length === 0) continue;
            
            let targetEmail = targetUser;
            if (targetUser === 'engenharia') {
                targetEmail = process.env.EMAIL_ENGENHARIA || 'assistencia@tecfag.com.br';
            } else if (!targetEmail.includes('@')) {
                const userRow = await dbGet('SELECT email FROM users WHERE username = ?', [targetUser]);
                if (userRow && userRow.email) {
                    targetEmail = userRow.email;
                } else {
                    targetEmail = `${targetUser}@tecfag.com.br`;
                }
            }
            
            let html = `
                <div style="font-family: Arial, sans-serif; font-size: 14px; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #dee2e6; border-radius: 8px; padding: 20px;">
                    <h2 style="color: #ef4444; border-bottom: 2px solid #ef4444; padding-bottom: 8px; margin-top: 0;">⚠️ Alerta de Higiene do Funil: Cards Atrasados</h2>
                    <p>Olá <strong>${targetUser}</strong>,</p>
                    <p>Os projetos industriais listados abaixo estão com prazo estourado e correm risco de <strong>cancelamento automático por inatividade</strong> se nenhuma ação for tomada.</p>
                    
                    <table style="width: 100%; border-collapse: collapse; margin: 15px 0;">
                        <thead>
                            <tr style="background-color: #f3f4f6;">
                                <th style="padding: 8px; border: 1px solid #cbd5e1; text-align: left;">Projeto</th>
                                <th style="padding: 8px; border: 1px solid #cbd5e1; text-align: left;">Cliente</th>
                                <th style="padding: 8px; border: 1px solid #cbd5e1; text-align: left;">Fase Atual</th>
                                <th style="padding: 8px; border: 1px solid #cbd5e1; text-align: center;">Atraso</th>
                                <th style="padding: 8px; border: 1px solid #cbd5e1; text-align: center;">Tempo p/ Cancelar</th>
                            </tr>
                        </thead>
                        <tbody>
            `;
            
            for (const item of list) {
                html += `
                            <tr>
                                <td style="padding: 8px; border: 1px solid #cbd5e1;"><code>${item.code}</code></td>
                                <td style="padding: 8px; border: 1px solid #cbd5e1;">${item.client}</td>
                                <td style="padding: 8px; border: 1px solid #cbd5e1; font-size: 12px;">${item.faseName}</td>
                                <td style="padding: 8px; border: 1px solid #cbd5e1; text-align: center; color: #ef4444; font-weight: bold;">+${item.delayDays} dias</td>
                                <td style="padding: 8px; border: 1px solid #cbd5e1; text-align: center; font-weight: bold;">${item.daysToCancel} dias</td>
                            </tr>
                `;
            }
            
            html += `
                        </tbody>
                    </table>
                    
                    <p style="font-weight: bold; color: #b45309;">👉 Ação Requerida:</p>
                    <p>Abra o MRP, acesse os cards listados e faça uma interação (adicione observações, anexe arquivos ou clique no botão <strong>"Prorrogar Prazo"</strong>) para restabelecer a validade do projeto.</p>
                    <hr style="border: none; border-top: 1px solid #cbd5e1; margin: 20px 0;">
                    <span style="font-size: 11px; color: #9ca3af;">Mensagem automática gerada pelo sistema de higiene do funil MRP Tecfag 2.</span>
                </div>
            `;
            
            await transporter.sendMail({
                from: `"MRP Tecfag" <${process.env.SMTP_USER}>`,
                to: targetEmail,
                subject: `⚠️ [MRP Tecfag] Alerta de Higiene: ${list.length} cards pendentes de ação`,
                html
            });
            console.log(`[AUTO-HIGIENE EMAIL] Alerta enviado com sucesso para ${targetEmail} (${list.length} cards)`);
        }
    } catch (err) {
        console.error("[AUTO-HIGIENE EMAIL ERROR] Falha ao enviar e-mails de alerta:", err.message);
    }
}

// POST /api/projects/:code/extend - Prorroga dinamicamente o prazo do projeto
app.post('/api/projects/:code/extend', authenticateToken, async (req, res) => {
    const { code } = req.params;
    const { justification } = req.body;
    
    if (!justification || justification.trim() === '') {
        return res.status(400).json({ error: 'Justificativa obrigatória para prorrogar o prazo.' });
    }
    
    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) return res.status(404).json({ error: 'Projeto não encontrado.' });
        
        const now = new Date();
        
        await dbRun('UPDATE projects SET faseEntryDate = ?, crm_last_interaction_date = ?, lastUpdate = ? WHERE code = ?', [
            now.toISOString(),
            now.toISOString(),
            now.toISOString(),
            code
        ]);
        
        const username = req.user ? req.user.username : 'Usuário';
        let extensionLabel = "+7 dias";
        let phaseRoleText = "da etapa atual";
        
        if (project.fase === 1) {
            extensionLabel = "+5 dias";
            phaseRoleText = "da Viabilidade Técnica de Especiais (Fase 1)";
        } else if (project.fase === 2) {
            extensionLabel = "+10 dias";
            phaseRoleText = "do Pedido Fechado no RD (Fase 2)";
        } else if (project.fase === 3) {
            extensionLabel = "+3 dias";
            phaseRoleText = "de Proforma, Câmbio & PO Fornecedor (Fase 3)";
        } else if (project.fase === 4) {
            extensionLabel = "+50 dias";
            phaseRoleText = "de Fabricação Internacional & Embarque (Fase 4)";
        } else if (project.fase === 5) {
            extensionLabel = "+40 dias";
            phaseRoleText = "de Trânsito Marítimo & EADI Bauru (Fase 5)";
        } else if (project.fase === 6) {
            extensionLabel = "+10 dias";
            phaseRoleText = "de Oficina, Setup & SAT (Fase 6)";
        } else if (project.fase === 7) {
            extensionLabel = "+5 dias";
            phaseRoleText = "de Faturamento, Entrega & Conclusão (Fase 7)";
        }
        
        const logText = `<strong>[PRAZO PRORROGADO]</strong> Usuário <strong>${username}</strong> prorrogou o prazo ${phaseRoleText} do projeto <code>${code}</code> (${extensionLabel}). Justificativa: ${justification}`;
        await dbRun(
            'INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)',
            [now.toISOString(), '#d97706', logText]
        );
        
        const actionText = `Prorrogou o prazo ${phaseRoleText} (${extensionLabel}). Justificativa: ${justification}`;
        await dbRun(
            'INSERT INTO project_audit_trail (projectCode, user, timestamp, action) VALUES (?, ?, ?, ?)',
            [code, username, now.toISOString(), actionText]
        );
        
        res.json({ success: true, newInteractionDate: now.toISOString(), phase: project.fase, extensionLabel });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Rotina de Auto-Higiene do Funil (Mover cards atrasados da Fase 1 ou Fase 2 para a Fase 7 após 20 dias)
async function runAutoPipelineHygiene() {
    try {
        const now = new Date();
        const projects = await dbAll("SELECT code, fase, faseEntryDate, crm_last_interaction_date, prazos, client FROM projects WHERE fase IN (1, 2)");
        
        for (const p of projects) {
            let prazos = {};
            try {
                prazos = p.prazos ? JSON.parse(p.prazos) : {};
            } catch(e) {}
            
            const phaseSlas = { 1: 5, 2: 10, 3: 3, 4: 50, 5: 40, 6: 10, 7: 5 };
            const defaultLimit = phaseSlas[p.fase] || 5;
            const limitDays = (prazos && prazos[`fase${p.fase}`] !== undefined) ? parseInt(prazos[`fase${p.fase}`]) : defaultLimit;
            const lastInteractionStr = p.crm_last_interaction_date || p.faseEntryDate;
            const lastInteractionDate = new Date(lastInteractionStr);
            const deadlineDate = new Date(lastInteractionDate.getTime() + limitDays * 24 * 60 * 60 * 1000);
            
            // Auto cancelamento ocorre após 20 dias de atraso pós-prazo
            const gracePeriodMs = 20 * 24 * 60 * 60 * 1000;
            const cancelDateThreshold = new Date(deadlineDate.getTime() + gracePeriodMs);
            
            if (now >= cancelDateThreshold) {
                console.log(`[AUTO-HIGIENE] Cancelando projeto ${p.code} por inatividade superior a 20 dias de atraso na Fase ${p.fase}.`);
                
                const motivo = `Cancelamento Automático por Inatividade (> 20 dias de atraso na Fase ${p.fase})`;
                const updateQuery = `
                    UPDATE projects SET 
                        fase = 8, 
                        motivoPerda = ?, 
                        lastUpdate = ?, 
                        validation_status = 'HOMOLOGADA'
                    WHERE code = ?
                `;
                await dbRun(updateQuery, [motivo, now.toISOString(), p.code]);
                
                // Gravar histórico de fase
                await dbRun(
                    'INSERT INTO project_phase_history (projectCode, fase, entryDate) VALUES (?, ?, ?)',
                    [p.code, 8, now.toISOString()]
                );
                
                // Gravar log de auditoria
                const logText = `<strong>[AUTO-HIGIENE]</strong> Projeto <code>${p.code}</code> de <strong>${p.client}</strong> foi cancelado automaticamente por inatividade superior a 20 dias de atraso na Fase ${p.fase}.`;
                await dbRun(
                    'INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)',
                    [now.toISOString(), '#ef4444', logText]
                );
                
                await dbRun(
                    'INSERT INTO project_audit_trail (projectCode, user, timestamp, action) VALUES (?, ?, ?, ?)',
                    [p.code, 'Sistema (Auto-Higiene)', now.toISOString(), `Cancelamento automático por inatividade na Fase ${p.fase}.`]
                );
            }
        }
    } catch (err) {
        console.error("[AUTO-HIGIENE ERROR] Falha ao rodar rotina de auto-higiene:", err.message);
    }
}

// GET /api/projects - Lista todos os projetos
app.get('/api/projects', authenticateToken, async (req, res) => {
    try {
        // Preservação estrita dos cards (rotina de auto-cancelamento do funil removida definitivamente)
        const rows = await dbAll('SELECT * FROM projects');

        // Pré-carrega ordens e itens de importação para enriquecer projetos caso colunas locais estejam nulas
        // Pré-carrega ordens, itens e DANFEs de importação para enriquecer projetos
        let stockOrdersMap = {};
        let stockOrdersByPrj = {};
        let stockOrderItemsMap = {};
        try {
            const stockOrders = await dbAll('SELECT * FROM stock_orders');
            const stockItems = await dbAll('SELECT * FROM stock_order_items');
            const stockNfes = await dbAll('SELECT order_id, nfe_number FROM stock_order_nfes WHERE nfe_number IS NOT NULL');
            const stockNfesMap = {};
            stockNfes.forEach(n => {
                if (!stockNfesMap[n.order_id]) stockNfesMap[n.order_id] = [];
                stockNfesMap[n.order_id].push(n.nfe_number);
            });

            stockItems.forEach(it => {
                if (!stockOrderItemsMap[it.order_id]) stockOrderItemsMap[it.order_id] = [];
                stockOrderItemsMap[it.order_id].push(it);
            });

            stockOrders.forEach(so => {
                const soItems = stockOrderItemsMap[so.id] || [];
                const soObj = {
                    ...so,
                    items: soItems,
                    nfes: stockNfesMap[so.id] || []
                };

                // Coletar todos os projetos vinculados a esta ordem (seja pelo cabeçalho ou pelas linhas de item)
                const linkedPrjCodes = new Set();
                if (so.project_code) linkedPrjCodes.add(so.project_code);
                soItems.forEach(it => {
                    if (it.project_code) linkedPrjCodes.add(it.project_code);
                });

                linkedPrjCodes.forEach(pCode => {
                    if (!stockOrdersMap[pCode]) stockOrdersMap[pCode] = soObj;
                    if (!stockOrdersByPrj[pCode]) stockOrdersByPrj[pCode] = [];
                    stockOrdersByPrj[pCode].push(soObj);
                });
            });
        } catch (e) {
            console.warn('[PROJECTS FETCH] Erro ao mapear ordens de importação:', e.message);
        }

        let formatted = rows.map(p => {
            let machinesParsed = [];
            try {
                machinesParsed = p.machines ? JSON.parse(p.machines) : [];
            } catch (e) {}
            if (!machinesParsed || !Array.isArray(machinesParsed) || machinesParsed.length === 0) {
                machinesParsed = [{ sku: p.sku, serial: p.serial, route: p.route }];
            }

            let importItemsParsed = [];
            try {
                if (p.import_items) {
                    importItemsParsed = typeof p.import_items === 'string' ? JSON.parse(p.import_items) : p.import_items;
                }
            } catch (e) {}

            // Fallback para recuperar dados a partir da ordem de importação se o card já foi transferido
            const shortCode = p.code ? p.code.replace(/^PRJTEC0+/, 'PRJ') : '';
            const linkedOrder = stockOrdersMap[p.code] || stockOrdersMap[shortCode];
            let supp = p.import_supplier || (linkedOrder ? linkedOrder.supplier_name : null);
            let invNum = p.import_invoice_number || (linkedOrder ? linkedOrder.invoice_number : null);
            let curr = p.import_currency || (linkedOrder ? linkedOrder.currency : 'USD');

            // Calcular itens específicos e FOB proporcional se a ordem for compartilhada
            let projectSpecificItems = [];
            let calculatedPrjFob = 0;
            if (linkedOrder && Array.isArray(linkedOrder.items)) {
                projectSpecificItems = linkedOrder.items.filter(it => it.project_code === p.code || it.project_code === shortCode);
                if (projectSpecificItems.length === 0 && linkedOrder.project_code === p.code) {
                    projectSpecificItems = linkedOrder.items; // Fallback para ordem legado 100% monoprojeto
                }
                projectSpecificItems.forEach(it => {
                    const itQ = parseFloat(it.qty_ordered) || 1;
                    const itU = parseFloat(it.unit_price_fob) || 0;
                    calculatedPrjFob += (parseFloat(it.total_price_fob) || (itQ * itU));
                });
            }

            let fobVal = linkedOrder
                ? (calculatedPrjFob > 0 ? calculatedPrjFob : (parseFloat(linkedOrder.total_fob_value) > 0 ? parseFloat(linkedOrder.total_fob_value) : (parseFloat(p.import_total_fob_value) || 0)))
                : (parseFloat(p.import_total_fob_value) || 0);

            if (projectSpecificItems.length > 0) {
                importItemsParsed = projectSpecificItems.map((oi, idx) => ({
                    item_no: idx + 1,
                    sku: oi.sku,
                    description: oi.description,
                    qty_ordered: oi.qty_ordered,
                    unit_price_fob: oi.unit_price_fob,
                    total_price_fob: oi.total_price_fob,
                    project_code: oi.project_code,
                    client_name: oi.client_name
                }));
            }

            // Sincronização Canônica da Fase do Projeto (Etapa 2 da Estabilização)
            const chkParsed = safeJsonParse(p.checklist, {});
            const effectiveFase = computeCanonicalProjectPhase({
                ...p,
                checklist: chkParsed,
                has_import_order: !!linkedOrder,
                import_stage: linkedOrder ? linkedOrder.stage : p.import_stage,
                import_po_number: linkedOrder ? linkedOrder.po_number : null,
                import_order_id: linkedOrder ? linkedOrder.id : null
            });

            if (effectiveFase !== p.fase) {
                dbRun('UPDATE projects SET fase = ? WHERE code = ?', [effectiveFase, p.code]).catch(() => {});
            }

            const canonImportStage = computeCanonicalImportStage({
                ...p,
                checklist: chkParsed
            }) || (linkedOrder ? linkedOrder.stage : p.import_stage) || 'PO_EMITIDA';

            // Consolidar DANFEs de todas as ordens vinculadas ao projeto (todos os fornecedores e adições)
            const prjOrders = (stockOrdersByPrj[p.code] || []).concat(stockOrdersByPrj[shortCode] || []);
            let consolidatedDanfe = p.danfe_number || '';
            if (prjOrders.length > 0) {
                const danfeSet = new Set();
                if (consolidatedDanfe) {
                    consolidatedDanfe.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean).forEach(n => danfeSet.add(n));
                }
                prjOrders.forEach(o => {
                    if (o.nfe_number) {
                        o.nfe_number.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean).forEach(n => danfeSet.add(n));
                    }
                    (o.nfes || []).forEach(n => {
                        n.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean).forEach(x => danfeSet.add(x));
                    });
                });
                if (danfeSet.size > 0) {
                    consolidatedDanfe = Array.from(danfeSet).sort((a, b) => (parseInt(a.replace(/\D/g, '')) || 0) - (parseInt(b.replace(/\D/g, '')) || 0)).join(', ');
                }
            }

            return {
                ...p,
                danfe_number: consolidatedDanfe || p.danfe_number,
                fase: effectiveFase,
                has_import_order: !!linkedOrder,
                import_stage: ((effectiveFase >= 3 && effectiveFase <= 6) ? canonImportStage : null),
                import_po_number: linkedOrder ? linkedOrder.po_number : null,
                import_order_id: linkedOrder ? linkedOrder.id : null,
                import_supplier: supp,
                import_invoice_number: invNum,
                import_total_fob_value: fobVal,
                import_currency: curr,
                import_items: importItemsParsed,
                import_transport_mode: p.import_transport_mode || (linkedOrder ? linkedOrder.transport_mode : 'MARITIMO'),
                import_courier_service: p.import_courier_service || (linkedOrder ? linkedOrder.courier_service : null),
                import_tracking_number: p.import_tracking_number || (linkedOrder ? linkedOrder.tracking_number : null),
                checklist: safeJsonParse(p.checklist, {}),
                prazos: safeJsonParse(p.prazos, {}),
                setup_specs: safeJsonParse(p.setup_specs, {}),
                spare_parts_recommendations: safeJsonParse(p.spare_parts_recommendations, []),
                sellers_json: safeJsonParse(p.sellers_json, []),
                machines: machinesParsed
            };
        });

        // Filtrar por vendedor se o usuário logado tiver a role VENDAS (exceto vendas6)
        if (req.user && req.user.role === 'VENDAS' && req.user.username !== 'vendas6' && req.user.username !== 'vendas6@tecfag.com.br') {
            const u = req.user.username.toLowerCase();
            const uEmail = (getUserEmail(u) || u).toLowerCase();
            formatted = formatted.filter(p => {
                const creator = (p.checklist && p.checklist.diagnostico_user) ? p.checklist.diagnostico_user.toLowerCase() : '';
                const contact = (p.contact || '').toLowerCase();
                const sellersArr = Array.isArray(p.sellers_json) ? p.sellers_json : [];

                if (sellersArr.some(s => s && ((s.legacy_key && s.legacy_key.toLowerCase() === u) || (s.email && s.email.toLowerCase() === uEmail) || (s.name && s.name.toLowerCase() === u)))) {
                    return true;
                }
                if (creator === u || creator === uEmail) return true;
                if (u === 'vendas' && (creator.includes('diana') || contact.includes('diana') || contact.includes('vendas14'))) return true;
                if (u === 'vendas1' && (creator.includes('alex') || contact.includes('alex') || contact.includes('vendas21'))) return true;
                if (u === 'vendas2' && (creator.includes('jhordan') || contact.includes('jhordan') || contact.includes('vendas4@'))) return true;
                if (u === 'vendas3' && (creator.includes('nardeli') || contact.includes('nardeli') || contact.includes('vendas17'))) return true;
                if (u === 'vendas4' && (creator.includes('lucas') || contact.includes('lucas') || contact.includes('vendas19'))) return true;
                if (u === 'vendas6' && (creator.includes('patricia') || creator.includes('patrícia') || contact.includes('patricia') || contact.includes('patrícia') || contact.includes('vendas6'))) return true;
                return false;
            });
        }

        res.json(formatted);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao listar projetos: ' + err.message });
    }
});

// GET /api/projects/next-code - Gera o próximo código de projeto globalmente único (sequência estritamente crescente, sem reciclar códigos antigos)
app.get('/api/projects/next-code', async (req, res) => {
    try {
        const rows = await dbAll('SELECT code FROM projects');
        let maxNum = 0;
        rows.forEach(r => {
            const m = r.code && r.code.match(/^PRJTEC(\d+)$/);
            if (m) {
                const num = parseInt(m[1], 10);
                if (num > maxNum) maxNum = num;
            }
        });
        const commentRows = await dbAll('SELECT DISTINCT projectCode FROM comments');
        commentRows.forEach(r => {
            const m = r.projectCode && r.projectCode.match(/^PRJTEC(\d+)$/);
            if (m) {
                const num = parseInt(m[1], 10);
                if (num > maxNum) maxNum = num;
            }
        });
        const nextNum = maxNum + 1;
        const finalCode = `PRJTEC${String(nextNum).padStart(9, '0')}`;
        res.json({ nextCode: finalCode });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao gerar próximo código: ' + err.message });
    }
});

// GET /api/projects/:code - Retorna um projeto específico
app.get('/api/projects/:code', async (req, res) => {
    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [req.params.code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }
        let machinesParsed = [];
        try {
            machinesParsed = project.machines ? JSON.parse(project.machines) : [];
        } catch (e) {}
        if (!machinesParsed || !Array.isArray(machinesParsed) || machinesParsed.length === 0) {
            machinesParsed = [{ sku: project.sku, serial: project.serial, route: project.route }];
        }
        project.checklist = safeJsonParse(project.checklist, {});
        project.prazos = safeJsonParse(project.prazos, {});
        project.setup_specs = safeJsonParse(project.setup_specs, {});
        project.spare_parts_recommendations = safeJsonParse(project.spare_parts_recommendations, []);
        project.sellers_json = safeJsonParse(project.sellers_json, []);
        project.machines = machinesParsed;

        let importItemsParsed = [];
        try {
            if (project.import_items) {
                importItemsParsed = typeof project.import_items === 'string' ? JSON.parse(project.import_items) : project.import_items;
            }
        } catch (e) {}

        // Fallback para recuperar dados a partir da ordem de importação se o card foi transferido
        try {
            const stockOrder = await dbGet('SELECT * FROM stock_orders WHERE project_code = ?', [project.code]);
            if (stockOrder) {
                if (stockOrder.supplier_name) project.import_supplier = stockOrder.supplier_name;
                if (stockOrder.invoice_number) project.import_invoice_number = stockOrder.invoice_number;
                if (stockOrder.currency) project.import_currency = stockOrder.currency;
                if (parseFloat(stockOrder.total_fob_value) > 0) {
                    project.import_total_fob_value = parseFloat(stockOrder.total_fob_value);
                }
                if (!project.import_transport_mode && stockOrder.transport_mode) project.import_transport_mode = stockOrder.transport_mode;
                if (!project.import_courier_service && stockOrder.courier_service) project.import_courier_service = stockOrder.courier_service;
                if (!project.import_tracking_number && stockOrder.tracking_number) project.import_tracking_number = stockOrder.tracking_number;
                const orderItems = await dbAll('SELECT sku, description, qty_ordered, unit_price_fob, total_price_fob FROM stock_order_items WHERE order_id = ?', [stockOrder.id]);
                if (orderItems && orderItems.length > 0) {
                    importItemsParsed = orderItems.map((oi, idx) => ({
                        item_no: idx + 1,
                        sku: oi.sku,
                        description: oi.description,
                        qty_ordered: oi.qty_ordered,
                        unit_price_fob: oi.unit_price_fob,
                        total_price_fob: oi.total_price_fob
                    }));
                }
            }
        } catch (e) {}

        project.import_items = importItemsParsed;
        project.fase = computeCanonicalProjectPhase(project);

        // Sincronizar e consolidar todas as DANFEs de importação de todos os fornecedores/ordens vinculados na Doca
        try {
            const syncedDanfes = await syncProjectDanfeNumbersFromAllOrders(project.code);
            if (syncedDanfes) {
                project.import_danfe_numbers = syncedDanfes;
            }
        } catch (e) {
            console.warn('[PROJECT DANFE SYNC ERROR]', e.message);
        }

        // Restrição de vendedor para rota individual
        if (req.user && req.user.role === 'VENDAS' && req.user.username !== 'vendas6' && req.user.username !== 'vendas6@tecfag.com.br') {
            const u = req.user.username.toLowerCase();
            const uEmail = (getUserEmail(u) || u).toLowerCase();
            const creator = (project.checklist && project.checklist.diagnostico_user) ? project.checklist.diagnostico_user.toLowerCase() : '';
            const sellersArr = Array.isArray(project.sellers_json) ? project.sellers_json : [];
            const inSellersList = sellersArr.some(s => s && ((s.legacy_key && s.legacy_key.toLowerCase() === u) || (s.email && s.email.toLowerCase() === uEmail) || (s.name && s.name.toLowerCase() === u)));
            if (creator !== u && creator !== uEmail && !inSellersList) {
                return res.status(403).json({ error: 'Acesso negado: Você não tem permissão para visualizar este projeto.' });
            }
        }

        res.json(project);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao buscar projeto: ' + err.message });
    }
});

// GET /api/projects/:code/audit - Retorna o histórico de auditoria de um card
app.get('/api/projects/:code/audit', authenticateToken, async (req, res) => {
    try {
        const rows = await dbAll('SELECT user, timestamp, action FROM project_audit_trail WHERE projectCode = ? ORDER BY timestamp DESC', [req.params.code]);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao buscar histórico de auditoria: ' + err.message });
    }
});

// GET /api/products - Retorna a lista de SKUs e produtos cadastrados
app.get('/api/products', authenticateToken, async (req, res) => {
    try {
        const productsPath = path.join(__dirname, 'data', 'products.json');
        if (fs.existsSync(productsPath)) {
            const data = fs.readFileSync(productsPath, 'utf8');
            res.json(JSON.parse(data));
        } else {
            res.json([]);
        }
    } catch (err) {
        res.status(500).json({ error: 'Erro ao carregar SKUs: ' + err.message });
    }
});

// GET /api/segment-templates - Retorna todos os templates de segmento cadastrados no banco
app.get('/api/segment-templates', authenticateToken, async (req, res) => {
    try {
        const rows = await dbAll('SELECT * FROM segment_templates');
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao carregar templates de segmento: ' + err.message });
    }
});

// PUT /api/segment-templates/:segment - Atualiza o template de um segmento específico (apenas Admin/Gerente/Diretor)
app.put('/api/segment-templates/:segment', authenticateToken, async (req, res) => {
    const { segment } = req.params;
    const { template } = req.body;

    if (req.user.role !== 'ALL' && req.user.role !== 'GERENTE' && req.user.role !== 'DIRETOR') {
        return res.status(403).json({ error: 'Acesso negado: Apenas a diretoria ou administração podem editar templates.' });
    }

    if (typeof template !== 'string') {
        return res.status(400).json({ error: 'O template deve ser fornecido em formato de texto.' });
    }

    try {
        await dbRun('UPDATE segment_templates SET template = ? WHERE segment = ?', [template, segment]);
        res.json({ success: true, message: `Template do segmento "${segment}" atualizado com sucesso.` });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao atualizar template de segmento: ' + err.message });
    }
});

// GET /api/projects/:code/comments - Retorna todos os comentários de um projeto
app.get('/api/projects/:code/comments', authenticateToken, async (req, res) => {
    try {
        const comments = await dbAll('SELECT * FROM comments WHERE projectCode = ? ORDER BY id ASC', [req.params.code]);
        res.json(comments);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao carregar comentários: ' + err.message });
    }
});

// POST /api/projects/:code/comments - Adiciona comentário(s) com suporte a múltiplos anexos (máx 50MB/cada) e controle de SLA
app.post('/api/projects/:code/comments', authenticateToken, upload.any(), async (req, res) => {
    const { code } = req.params;
    const { message, is_vendor_query } = req.body;
    const files = (req.files && Array.isArray(req.files) && req.files.length > 0)
        ? req.files
        : (req.file ? [req.file] : []);
    const user = req.user ? req.user.username : 'Sistema';

    if ((!message || message.trim() === '') && files.length === 0) {
        return res.status(400).json({ error: 'A mensagem do comentário ou ao menos um arquivo anexo é obrigatório.' });
    }

    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }

        const timestamp = new Date().toISOString();
        const cleanMessage = message ? message.trim() : '';

        // Se não houver arquivos, insere o registro com o texto da mensagem
        if (files.length === 0) {
            await dbRun(`INSERT INTO comments (projectCode, user, message, dateAdded, attachmentPath, attachmentName) VALUES (?, ?, ?, ?, ?, ?)`, [
                code,
                user,
                cleanMessage,
                timestamp,
                null,
                null
            ]);
        } else {
            // Insere cada arquivo como um anexo. O primeiro registro leva a mensagem descritiva (se houver)
            for (let i = 0; i < files.length; i++) {
                const f = files[i];
                const attachmentPath = 'uploads/' + f.filename;
                const attachmentName = f.originalname;
                const msg = (i === 0) ? cleanMessage : '';
                await dbRun(`INSERT INTO comments (projectCode, user, message, dateAdded, attachmentPath, attachmentName) VALUES (?, ?, ?, ?, ?, ?)`, [
                    code,
                    user,
                    msg,
                    timestamp,
                    attachmentPath,
                    attachmentName
                ]);
            }
        }

        const isQuery = is_vendor_query === true || is_vendor_query === 'true' || is_vendor_query === '1';

        if (isQuery) {
            // A Engenharia marcou como pergunta para o Vendedor -> Pausa SLA e define waiting_vendor = 1
            const reasonText = cleanMessage || (files.length > 0 ? `Anexos: ${files.map(f => f.originalname).join(', ')}` : '');
            await dbRun(`UPDATE projects SET crm_last_comment_user = ?, crm_last_interaction_date = ?, waiting_vendor = 1, waiting_vendor_since = ?, waiting_vendor_reason = ? WHERE code = ?`, [
                user,
                timestamp,
                timestamp,
                reasonText,
                code
            ]);

            await recordAuditLog(code, user, `Solicitou esclarecimento ao Vendedor. Card marcado como "Aguardando Vendedor" e SLA pausado.`);

            broadcastNotification('WAITING_VENDOR_STATUS_CHANGED', {
                code,
                waiting_vendor: 1,
                waiting_vendor_since: timestamp,
                waiting_vendor_reason: reasonText,
                user
            });
        } else {
            // Comentário normal: Se estava aguardando vendedor, verificar se a resposta desbloqueia o projeto
            if (project.waiting_vendor === 1) {
                let pausedDelta = 0;
                if (project.waiting_vendor_since) {
                    const start = new Date(project.waiting_vendor_since).getTime();
                    const end = new Date(timestamp).getTime();
                    if (end > start) {
                        pausedDelta = Math.floor((end - start) / 1000);
                    }
                }
                const newTotalPaused = (project.paused_sla_seconds || 0) + pausedDelta;

                await dbRun(`UPDATE projects SET crm_last_comment_user = ?, crm_last_interaction_date = ?, waiting_vendor = 0, waiting_vendor_since = NULL, waiting_vendor_reason = NULL, paused_sla_seconds = ? WHERE code = ?`, [
                    user,
                    timestamp,
                    newTotalPaused,
                    code
                ]);

                const compensationHours = (pausedDelta / 3600).toFixed(1);
                await recordAuditLog(code, user, `Vendedor respondeu no card. Bloqueio encerrado e SLA da Engenharia retomado (+${compensationHours}h de compensação).`);

                broadcastNotification('WAITING_VENDOR_STATUS_CHANGED', {
                    code,
                    waiting_vendor: 0,
                    paused_sla_seconds: newTotalPaused,
                    user
                });
            } else {
                await dbRun(`UPDATE projects SET crm_last_comment_user = ?, crm_last_interaction_date = ? WHERE code = ?`, [
                    user,
                    timestamp,
                    code
                ]);
            }
        }

        // Disparar notificação em tempo real via SSE
        broadcastNotification('COMMENT_ADDED', {
            code,
            user,
            message: cleanMessage,
            dateAdded: timestamp,
            filesCount: files.length,
            is_vendor_query: isQuery
        });

        res.status(201).json({ 
            success: true, 
            user, 
            dateAdded: timestamp, 
            message: cleanMessage,
            filesCount: files.length,
            is_vendor_query: isQuery
        });
    } catch (err) {
        if (Array.isArray(files)) {
            for (const f of files) {
                if (f && f.path && fs.existsSync(f.path)) {
                    try { fs.unlinkSync(f.path); } catch (e) {}
                }
            }
        }
        res.status(500).json({ error: 'Erro ao salvar comentário: ' + err.message });
    }
});

// DELETE /api/projects/:code/comments/:id - Remove um comentário específico
app.delete('/api/projects/:code/comments/:id', authenticateToken, async (req, res) => {
    const { code, id } = req.params;
    try {
        const comment = await dbGet('SELECT * FROM comments WHERE id = ? AND projectCode = ?', [id, code]);
        if (!comment) return res.status(404).json({ error: 'Mensagem não encontrada.' });
        if (comment.attachmentPath) {
            const fullPath = path.join(__dirname, comment.attachmentPath.startsWith('/') ? comment.attachmentPath.slice(1) : comment.attachmentPath);
            if (fs.existsSync(fullPath)) {
                try { fs.unlinkSync(fullPath); } catch(e){}
            }
        }
        await dbRun('DELETE FROM comments WHERE id = ?', [id]);
        res.json({ success: true, message: 'Mensagem removida com sucesso!' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao remover comentário: ' + err.message });
    }
});

// DELETE /api/projects/:code/comments - Limpa todo o histórico de comentários do projeto
app.delete('/api/projects/:code/comments', authenticateToken, async (req, res) => {
    const { code } = req.params;
    try {
        const comments = await dbAll('SELECT attachmentPath FROM comments WHERE projectCode = ?', [code]);
        comments.forEach(c => {
            if (c.attachmentPath) {
                const fullPath = path.join(__dirname, c.attachmentPath.startsWith('/') ? c.attachmentPath.slice(1) : c.attachmentPath);
                if (fs.existsSync(fullPath)) {
                    try { fs.unlinkSync(fullPath); } catch(e){}
                }
            }
        });
        await dbRun('DELETE FROM comments WHERE projectCode = ?', [code]);
        res.json({ success: true, message: 'Histórico de mensagens limpo com sucesso!' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao limpar mensagens: ' + err.message });
    }
});

// POST /api/projects/:code/toggle-waiting-vendor - Alterna manualmente o status de bloqueio por dúvida
app.post('/api/projects/:code/toggle-waiting-vendor', authenticateToken, async (req, res) => {
    const { code } = req.params;
    const { waiting_vendor, reason } = req.body;
    const user = req.user ? req.user.username : 'Sistema';
    const timestamp = new Date().toISOString();

    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) return res.status(404).json({ error: 'Projeto não encontrado.' });

        const setWaiting = waiting_vendor !== undefined ? (waiting_vendor ? 1 : 0) : (project.waiting_vendor ? 0 : 1);

        if (setWaiting === 1) {
            await dbRun(`UPDATE projects SET waiting_vendor = 1, waiting_vendor_since = ?, waiting_vendor_reason = ?, lastUpdate = ? WHERE code = ?`, [
                timestamp, reason || 'Solicitação de esclarecimento técnico', timestamp, code
            ]);
            await recordAuditLog(code, user, `Marcou o projeto como "Aguardando Vendedor" (SLA pausado).`);
            broadcastNotification('WAITING_VENDOR_STATUS_CHANGED', { code, waiting_vendor: 1, waiting_vendor_since: timestamp, user });
        } else {
            let pausedDelta = 0;
            if (project.waiting_vendor_since) {
                const start = new Date(project.waiting_vendor_since).getTime();
                const end = new Date(timestamp).getTime();
                if (end > start) {
                    pausedDelta = Math.floor((end - start) / 1000);
                }
            }
            const newTotalPaused = (project.paused_sla_seconds || 0) + pausedDelta;
            await dbRun(`UPDATE projects SET waiting_vendor = 0, waiting_vendor_since = NULL, waiting_vendor_reason = NULL, paused_sla_seconds = ?, lastUpdate = ? WHERE code = ?`, [
                newTotalPaused, timestamp, code
            ]);
            await recordAuditLog(code, user, `Desbloqueou o projeto manualmente. SLA da Engenharia retomado.`);
            broadcastNotification('WAITING_VENDOR_STATUS_CHANGED', { code, waiting_vendor: 0, paused_sla_seconds: newTotalPaused, user });
        }

        const updated = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        res.json({ success: true, project: updated });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao alternar status de bloqueio: ' + err.message });
    }
});

// Função auxiliar para enviar notificações por Webhook
async function sendWebhookNotification(event, details) {
    const webhookUrl = process.env.WEBHOOK_URL;
    if (!webhookUrl) return;

    try {
        let message = "";
        const timestamp = new Date().toLocaleTimeString() + ' ' + new Date().toLocaleDateString();

        if (event === 'CREATE') {
            message = `🆕 **[NOVO PROJETO CADASTRADO]**\n**Código**: \`${details.code}\`\n**Cliente**: \`${details.client}\`\n**PM/Responsável**: \`${details.pm}\`\n**SKU Original**: \`${details.sku}\`\n**Data**: \`${timestamp}\``;
        } else if (event === 'PHASE_CHANGE') {
            const phaseLabels = {
                1: 'Fase 1: Engenharia de Aplicação & Escopo',
                2: 'Fase 2: Comercial & Contrato',
                3: 'Fase 3: Proforma, Câmbio & Pagamento Inicial',
                4: 'Fase 4: Compras, Produção & Embarque',
                5: 'Fase 5: Transporte Marítimo & Nacionalização',
                6: 'Fase 6: Oficina, Instalação, Setup & SAT',
                7: 'Concluído ("Joinha" SAT)',
                8: 'Cancelado / Perdido'
            };
            const oldPhaseLabel = phaseLabels[details.oldFase] || `Fase ${details.oldFase}`;
            const newPhaseLabel = phaseLabels[details.newFase] || `Fase ${details.newFase}`;
            
            message = `🔔 **[MOVIMENTAÇÃO DE FASE]**\n**Projeto**: \`${details.code}\` (Cliente: *${details.client}*)\n➡️ **De**: *${oldPhaseLabel}*\n➡️ **Para**: *${newPhaseLabel}*\n👤 **Operador**: \`${details.user}\`\n**Data**: \`${timestamp}\``;
        } else if (event === 'DELETE') {
            message = `🗑️ **[PROJETO EXCLUÍDO]**\n**Projeto**: \`${details.code}\` foi deletado permanentemente da base.\n**Data**: \`${timestamp}\``;
        }

        if (!message) return;

        await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                text: message,
                content: message
            })
        });
        console.log(`[WEBHOOK] Notificação enviada com sucesso para: ${webhookUrl}`);
    } catch (err) {
        console.error('[WEBHOOK] Erro ao enviar notificação:', err.message);
    }
}

// GET /api/metrics - Retorna métricas gerenciais sobre os projetos (exclusivo gerência/diretoria)
app.get('/api/metrics', authenticateToken, async (req, res) => {
    if (req.user.role !== 'ALL' && req.user.role !== 'GERENTE' && req.user.role !== 'DIRETOR') {
        return res.status(403).json({ error: 'Acesso negado: Apenas a gerência ou diretoria podem visualizar métricas.' });
    }

    try {
        const projects = await dbAll('SELECT code, client, pm, sku, serial, route, fase, checklist, prazos, faseEntryDate, lastUpdate, motivoPerda, crm_value, crm_source, crm_lost_reason, crm_last_comment_user, crm_last_interaction_date FROM projects');
        
        let totalActive = 0;
        let totalFinished = 0;
        let totalLost = 0;
        let delayedCount = 0;
        
        const faseDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 };
        const delayedProjects = [];

        // CRM Stats
        let crmTotalValue = 0;
        let crmWonValue = 0;
        const sellersMap = {};
        const negligenceList = [];

        projects.forEach(p => {
            const fase = parseInt(p.fase) || 1;
            faseDistribution[fase] = (faseDistribution[fase] || 0) + 1;

            let checklistObj = {};
            try {
                checklistObj = p.checklist ? JSON.parse(p.checklist) : {};
            } catch(e) {}
            
            const seller = checklistObj.diagnostico_user || 'admin';
            const value = parseFloat(p.crm_value) || 0;

            const isDelivered = (fase === 7 || (fase === 8 && !p.crm_lost_reason && (!p.motivoPerda || p.motivoPerda === '')));
            const isLost = (fase === 8 && (!!p.crm_lost_reason || !!p.motivoPerda));

            if (isDelivered) {
                totalFinished++;
                crmWonValue += value;
                
                // Track seller wins
                if (!sellersMap[seller]) sellersMap[seller] = { seller, totalValue: 0, count: 0 };
                sellersMap[seller].totalValue += value;
                sellersMap[seller].count += 1;
            } else if (isLost) {
                totalLost++;
            } else {
                totalActive++;

                if ([1, 2, 3].includes(fase)) {
                    crmTotalValue += value;

                    // Check Negligence
                    const lastInteraction = p.crm_last_interaction_date || p.lastUpdate || p.faseEntryDate;
                    if (lastInteraction) {
                        const diffTime = Math.abs(new Date() - new Date(lastInteraction));
                        const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
                        const limitDays = fase === 1 ? 5 : 10;
                        
                        if (diffDays >= limitDays) {
                            negligenceList.push({
                                code: p.code,
                                client: p.client,
                                fase: fase,
                                seller: seller,
                                inactiveDays: diffDays
                            });
                        }
                    }
                }

                let prazosObj = {};
                try {
                    prazosObj = p.prazos ? JSON.parse(p.prazos) : {};
                } catch(e) {}

                const defaults = { 1: 5, 2: 10, 3: 3, 4: 50, 5: 40, 6: 10, 7: 5 };
                const deadlineDays = prazosObj[`fase${fase}`] !== undefined ? parseInt(prazosObj[`fase${fase}`]) : (defaults[fase] || 7);
                
                const entryDateStr = p.faseEntryDate || p.lastUpdate || new Date().toISOString();
                const daysInPhase = Math.floor((new Date() - new Date(entryDateStr)) / (24 * 60 * 60 * 1000));

                if (daysInPhase > deadlineDays) {
                    delayedCount++;
                    
                    const phaseResponsible = {
                        1: 'Viabilidade Técnica (Especiais)',
                        2: 'Pedido Fechado (Venda Ganha)',
                        3: 'Proforma, Câmbio & PO Fornecedor',
                        4: 'Fabricação Internacional & Embarque',
                        5: 'Trânsito Marítimo & EADI Bauru',
                        6: 'Oficina, Setup & Testes (FAT/SAT)',
                        7: 'Faturamento, Entrega & Concluído'
                    };

                    delayedProjects.push({
                        code: p.code,
                        client: p.client,
                        pm: p.pm,
                        fase: fase,
                        daysInPhase: daysInPhase,
                        deadline: deadlineDays,
                        delayDays: daysInPhase - deadlineDays,
                        responsible: phaseResponsible[fase] || 'Desconhecido'
                    });
                }
            }
        });

        const sellersRanking = Object.values(sellersMap).sort((a, b) => b.totalValue - a.totalValue);
        const decided = totalFinished + totalLost;
        const winRate = decided > 0 ? Math.round((totalFinished / decided) * 100) : 0;

        res.json({
            totalActive,
            totalFinished,
            totalLost,
            delayedCount,
            winRate,
            faseDistribution,
            delayedProjects,
            crmTotalValue,
            crmWonValue,
            sellersRanking,
            negligenceList
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao compilar métricas: ' + err.message });
    }
});

// GET /api/metrics/lead-time - Retorna a média de dias que os projetos passam em cada fase (Lead Time)
app.get('/api/metrics/lead-time', authenticateToken, async (req, res) => {
    if (req.user.role !== 'ALL' && req.user.role !== 'GERENTE' && req.user.role !== 'DIRETOR') {
        return res.status(403).json({ error: 'Acesso negado: Apenas a gerência ou diretoria podem visualizar métricas de tempo.' });
    }

    try {
        // Obter as durações históricas concluídas do histórico excluindo projetos cancelados/perdidos
        const history = await dbAll(`
            SELECT h.fase, h.durationDays 
            FROM project_phase_history h
            LEFT JOIN projects p ON h.projectCode = p.code
            WHERE h.durationDays IS NOT NULL 
              AND (p.motivoPerda IS NULL OR p.motivoPerda = '')
              AND (p.crm_lost_reason IS NULL OR p.crm_lost_reason = '')
        `);
        
        // Obter projetos ativos para somar o tempo em andamento (apenas ativos das fases 1 a 6)
        const activeProjects = await dbAll(`
            SELECT code, fase, faseEntryDate 
            FROM projects 
            WHERE fase BETWEEN 1 AND 6 
              AND (motivoPerda IS NULL OR motivoPerda = '')
              AND (crm_lost_reason IS NULL OR crm_lost_reason = '')
        `);
        
        const phaseNomes = {
            1: 'Viabilidade Técnica (Especiais)',
            2: 'Pedido Fechado (Venda RD)',
            3: 'Proforma, Câmbio & PO',
            4: 'Fabricação Internacional',
            5: 'Trânsito Marítimo & EADI Bauru',
            6: 'Oficina, Setup & SAT',
            7: 'Faturamento, Entrega & Concluído'
        };

        const sums = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 };
        const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 };

        // Somar tempos das transições passadas finalizadas
        history.forEach(h => {
            if (sums[h.fase] !== undefined) {
                const days = parseFloat(h.durationDays) || 0;
                if (days >= 0 && days < 365) {
                    sums[h.fase] += days;
                    counts[h.fase] += 1;
                }
            }
        });

        // Somar tempo em andamento das fases dos projetos ativos no momento
        activeProjects.forEach(p => {
            if (sums[p.fase] !== undefined && p.faseEntryDate) {
                const diffTime = Math.abs(new Date() - new Date(p.faseEntryDate));
                const partialDays = diffTime / (1000 * 60 * 60 * 24);
                if (partialDays >= 0 && partialDays < 365) {
                    sums[p.fase] += partialDays;
                    counts[p.fase] += 1;
                }
            }
        });

        const leadTimes = [];
        for (let f = 1; f <= 7; f++) {
            const avg = counts[f] > 0 ? parseFloat((sums[f] / counts[f]).toFixed(1)) : 0.0;
            leadTimes.push({
                fase: f,
                nome: phaseNomes[f],
                avgDays: avg,
                count: counts[f]
            });
        }

        res.json(leadTimes);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao calcular tempos médios: ' + err.message });
    }
});

// Clientes SSE ativos para notificações em tempo real
const sseClients = new Set();

// GET /api/notifications/stream - Server-Sent Events (SSE) para notificações em tempo real
app.get('/api/notifications/stream', (req, res) => {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });

    res.write('retry: 5000\n\n');

    const client = { res };
    sseClients.add(client);

    req.on('close', () => {
        sseClients.delete(client);
    });
});

// Disparar uma notificação SSE em tempo real para todos os clientes ativos
function broadcastNotification(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    sseClients.forEach(client => {
        try {
            client.res.write(payload);
        } catch (e) {
            sseClients.delete(client);
        }
    });
}

// Gravar log de auditoria do card no SQLite
async function recordAuditLog(projectCode, user, action) {
    try {
        await dbRun('INSERT INTO project_audit_trail (projectCode, user, timestamp, action) VALUES (?, ?, ?, ?)', [
            projectCode,
            user || 'Sistema',
            new Date().toISOString(),
            action
        ]);
    } catch (e) {
        console.error('[AUDIT ERROR] Falha ao registrar log de auditoria:', e);
    }
}

// Sincroniza e consolida todas as DANFEs de todos os fornecedores/ordens vinculados a um projeto
async function syncProjectDanfeNumbersFromAllOrders(projectCode) {
    if (!projectCode) return null;
    try {
        const shortCode = projectCode.replace(/^PRJTEC0+/, 'PRJ');
        const orders = await dbAll(
            'SELECT id, nfe_number FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number = ? OR po_number LIKE ?',
            [projectCode, shortCode, `PO-${shortCode}`, `PO-${shortCode}-%`]
        );
        if (!orders || orders.length === 0) return null;

        const orderIds = orders.map(o => o.id);
        const placeholders = orderIds.map(() => '?').join(',');
        const nfesRows = await dbAll(
            `SELECT nfe_number FROM stock_order_nfes WHERE order_id IN (${placeholders})`,
            orderIds
        );

        // Obter número atual cadastrado no projeto para preservar qualquer NF já existente
        const currentPrj = await dbGet('SELECT danfe_number FROM projects WHERE code = ?', [projectCode]);
        const currentDanfeStr = currentPrj ? (currentPrj.danfe_number || '') : '';

        const allNumbers = new Set();

        // 1. Números já gravados no projeto
        if (currentDanfeStr) {
            currentDanfeStr.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean).forEach(n => allNumbers.add(n));
        }

        // 2. Números das stock_orders vinculadas
        orders.forEach(o => {
            if (o.nfe_number) {
                o.nfe_number.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean).forEach(n => allNumbers.add(n));
            }
        });

        // 3. Números da tabela stock_order_nfes (todas as adições de todos os fornecedores)
        (nfesRows || []).forEach(row => {
            if (row.nfe_number) {
                row.nfe_number.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean).forEach(n => allNumbers.add(n));
            }
        });

        if (allNumbers.size === 0) return null;

        const consolidated = Array.from(allNumbers).sort((a, b) => {
            const na = parseInt(a.replace(/\D/g, '')) || 0;
            const nb = parseInt(b.replace(/\D/g, '')) || 0;
            return na - nb;
        }).join(', ');

        if (currentDanfeStr !== consolidated) {
            await dbRun('UPDATE projects SET danfe_number = ?, lastUpdate = ? WHERE code = ?', [
                consolidated,
                new Date().toISOString(),
                projectCode
            ]);
            console.log(`[SYNC PROJECT DANFE] Projeto ${projectCode} sincronizado com NF-e(s): ${consolidated}`);
        }

        return consolidated;
    } catch (e) {
        console.error('[SYNC DANFE NUMBERS ERROR]', e);
        return null;
    }
}

// Função auxiliar para extrair o site corporativo com base no domínio do e-mail da empresa
function extractWebsite(email) {
    if (!email) return '';
    const parts = email.split('@');
    if (parts.length < 2) return '';
    const domain = parts[1].toLowerCase().trim();
    const publicDomains = [
        'gmail.com', 'hotmail.com', 'outlook.com', 'yahoo.com', 'yahoo.com.br', 
        'live.com', 'icloud.com', 'aol.com', 'mail.com', 'zoho.com', 'protonmail.com',
        'terra.com.br', 'uol.com.br', 'bol.com.br', 'ig.com.br'
    ];
    if (publicDomains.includes(domain)) {
        return '';
    }
    return 'www.' + domain;
}

// Função auxiliar para consulta de CNPJ com 3 APIs redundantes de fallback e extração de dossiê completo
async function fetchCNPJWithFallback(cnpj) {
    // API 1: BrasilAPI
    try {
        console.log(`[CNPJ API] Tentando BrasilAPI para CNPJ: ${cnpj}`);
        const response = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`);
        if (response.status === 200) {
            const data = await response.json();
            
            // Porte
            const porteMap = { 1: 'Microempresa (ME)', 3: 'Empresa de Pequeno Porte (EPP)', 5: 'Demais (Média/Grande)' };
            const porteText = porteMap[data.codigo_porte] || data.porte || 'Não informado';

            // Simples Nacional
            const simplesText = data.opcao_pelo_simples === true ? 'Sim (Optante)' : 'Não (Lucro Presumido/Real)';

            // QSA
            const qsaParsed = (data.qsa || []).map(s => ({
                nome: s.nome_socio || '',
                cargo: s.qualificacao_socio || ''
            }));

            // CNAEs secundários
            const cnaesSecParsed = (data.cnaes_secundarios || []).map(c => ({
                codigo: c.codigo || '',
                descricao: c.descricao || ''
            }));

            // Endereço
            const endParts = [
                data.descricao_tipo_de_logradouro,
                data.logradouro,
                data.numero ? `, ${data.numero}` : '',
                data.complemento ? ` (${data.complemento})` : '',
                data.bairro ? ` - ${data.bairro}` : '',
                data.municipio ? ` - ${data.municipio}/${data.uf || ''}` : '',
                data.cep ? ` - CEP: ${data.cep}` : ''
            ].filter(Boolean).join('');

            return {
                valid: true,
                razao_social: data.razao_social,
                nome_fantasia: data.nome_fantasia || data.razao_social,
                situacao: (data.descricao_situacao_cadastral || '').toUpperCase(),
                cnae_codigo: data.cnae_fiscal || '',
                cnae_descricao: data.cnae_fiscal_descricao || '',
                email: data.email || '',
                website: extractWebsite(data.email),
                receita_data: {
                    capital_social: data.capital_social ? data.capital_social.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : 'Não informado',
                    porte: porteText,
                    data_abertura: data.data_inicio_atividade ? data.data_inicio_atividade.split('-').reverse().join('/') : 'Não informada',
                    endereco: endParts || 'Não informado',
                    contato: data.ddd_telefone_1 ? `(${data.ddd_telefone_1.substring(0, 2)}) ${data.ddd_telefone_1.substring(2)}` : 'Não informado',
                    simples: simplesText,
                    natureza_juridica: data.natureza_juridica || 'Não informado',
                    qsa: qsaParsed,
                    cnaes_secundarios: cnaesSecParsed
                }
            };
        } else if (response.status === 404) {
            return { error: 'CNPJ inexistente na base da Receita Federal.' };
        }
        console.warn(`[CNPJ API] BrasilAPI retornou status ${response.status}. Tentando fallback...`);
    } catch (e) {
        console.error(`[CNPJ API] Falha na BrasilAPI: ${e.message}. Tentando fallback...`);
    }

    // API 2: ReceitaWS
    try {
        console.log(`[CNPJ API] Tentando ReceitaWS para CNPJ: ${cnpj}`);
        const response = await fetch(`https://receitaws.com.br/v1/cnpj/${cnpj}`);
        if (response.status === 200) {
            const data = await response.json();
            if (data.status === 'ERROR') {
                return { error: data.message || 'CNPJ inexistente.' };
            }
            const cnaeObj = data.atividade_principal && data.atividade_principal[0] ? data.atividade_principal[0] : {};
            
            // Simples
            const simplesText = data.simples && data.simples.optante === true ? 'Sim (Optante)' : 'Não (Lucro Presumido/Real)';

            // QSA
            const qsaParsed = (data.qsa || []).map(s => ({
                nome: s.nome || '',
                cargo: s.qual || ''
            }));

            // CNAEs secundários
            const cnaesSecParsed = (data.atividades_secundarias || []).map(c => ({
                codigo: c.code ? c.code.replace(/\D/g, '') : '',
                descricao: c.text || ''
            }));

            // Endereço
            const endParts = [
                data.logradouro,
                data.numero ? `, ${data.numero}` : '',
                data.complemento ? ` (${data.complemento})` : '',
                data.bairro ? ` - ${data.bairro}` : '',
                data.municipio ? ` - ${data.municipio}/${data.uf || ''}` : '',
                data.cep ? ` - CEP: ${data.cep}` : ''
            ].filter(Boolean).join('');

            const capVal = parseFloat(data.capital_social);
            const capStr = !isNaN(capVal) ? capVal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : (data.capital_social || 'Não informado');

            return {
                valid: true,
                razao_social: data.nome,
                nome_fantasia: data.fantasia || data.nome,
                situacao: (data.situacao || '').toUpperCase(),
                cnae_codigo: cnaeObj.code ? cnaeObj.code.replace(/\D/g, '') : '',
                cnae_descricao: cnaeObj.text || '',
                email: data.email || '',
                website: extractWebsite(data.email),
                receita_data: {
                    capital_social: capStr,
                    porte: data.porte || 'Não informado',
                    data_abertura: data.abertura || 'Não informada',
                    endereco: endParts || 'Não informado',
                    contato: data.telefone || 'Não informado',
                    simples: simplesText,
                    natureza_juridica: data.natureza_juridica || 'Não informado',
                    qsa: qsaParsed,
                    cnaes_secundarios: cnaesSecParsed
                }
            };
        } else if (response.status === 429) {
            console.warn(`[CNPJ API] ReceitaWS retornou 429 (Limite atingido). Tentando próximo fallback...`);
        }
    } catch (e) {
        console.error(`[CNPJ API] Falha na ReceitaWS: ${e.message}. Tentando próximo fallback...`);
    }

    // API 3: CNPJ.ws
    try {
        console.log(`[CNPJ API] Tentando CNPJ.ws para CNPJ: ${cnpj}`);
        const response = await fetch(`https://publica.cnpj.ws/cnpj/${cnpj}`);
        if (response.status === 200) {
            const data = await response.json();
            const cnaeObj = data.estabelecimento && data.estabelecimento.atividade_principal ? data.estabelecimento.atividade_principal : {};
            const estab = data.estabelecimento || {};

            // Simples
            const simplesText = data.simples && data.simples.optante === 'sim' ? 'Sim (Optante)' : 'Não (Lucro Presumido/Real)';

            // QSA
            const qsaParsed = (data.socios || []).map(s => ({
                nome: s.nome || '',
                cargo: s.qualificacao_socio ? s.qualificacao_socio.descricao : 'Sócio'
            }));

            // CNAEs secundários
            const cnaeSecRaw = estab.atividades_secundarias || [];
            const cnaesSecParsed = cnaeSecRaw.map(c => ({
                codigo: c.subclasse ? c.subclasse.replace(/\D/g, '') : '',
                descricao: c.descricao || ''
            }));
            
            // Endereço
            const endParts = [
                estab.tipo_logradouro,
                estab.logradouro,
                estab.numero ? `, ${estab.numero}` : '',
                estab.complemento ? ` (${estab.complemento})` : '',
                estab.bairro ? ` - ${estab.bairro}` : '',
                estab.cidade ? ` - ${estab.cidade.nome}/${estab.estado ? estab.estado.sigla : ''}` : '',
                estab.cep ? ` - CEP: ${estab.cep}` : ''
            ].filter(Boolean).join('');

            const capSocial = data.capital_social || estab.capital_social;
            const capVal = parseFloat(capSocial);
            const capStr = !isNaN(capVal) ? capVal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : 'Não informado';

            return {
                valid: true,
                razao_social: data.estabelecimento.razao_social || data.razao_social,
                nome_fantasia: data.estabelecimento.nome_fantasia || data.estabelecimento.razao_social || data.razao_social,
                situacao: (data.estabelecimento.situacao_cadastral || '').toUpperCase(),
                cnae_codigo: cnaeObj.subclasse ? cnaeObj.subclasse.replace(/\D/g, '') : '',
                cnae_descricao: cnaeObj.descricao || '',
                email: estab.email || '',
                website: extractWebsite(estab.email),
                receita_data: {
                    capital_social: capStr,
                    porte: data.porte ? data.porte.descricao : 'Não informado',
                    data_abertura: estab.data_inicio_atividade ? estab.data_inicio_atividade.split('-').reverse().join('/') : 'Não informada',
                    endereco: endParts || 'Não informado',
                    contato: estab.telefone1 ? `(${estab.ddd1}) ${estab.telefone1}` : 'Não informado',
                    simples: simplesText,
                    natureza_juridica: data.natureza_juridica ? data.natureza_juridica.descricao : 'Não informado',
                    qsa: qsaParsed,
                    cnaes_secundarios: cnaesSecParsed
                }
            };
        } else if (response.status === 404) {
            return { error: 'CNPJ inexistente.' };
        }
    } catch (e) {
        console.error(`[CNPJ API] Falha na CNPJ.ws: ${e.message}`);
    }

    return { error: 'Não foi possível validar o CNPJ. Todos os servidores da Receita Federal falharam.' };
}

// GET /api/cnpj/:cnpj - Valida e consulta CNPJ com triplo fallback
app.get('/api/cnpj/:cnpj', authenticateToken, async (req, res) => {
    let { cnpj } = req.params;
    cnpj = cnpj.replace(/\D/g, ''); // Limpa formatação

    if (cnpj.length !== 14) {
        return res.status(400).json({ error: 'O CNPJ deve conter exatamente 14 dígitos.' });
    }

    try {
        const result = await fetchCNPJWithFallback(cnpj);
        
        if (result.error) {
            return res.status(400).json({ error: result.error });
        }

        // Verificar se está ativo
        if (result.situacao !== 'ATIVA' && result.situacao !== 'ATIVO') {
            return res.status(400).json({ 
                error: `Atenção: Este CNPJ está com situação cadastral ${result.situacao || 'INATIVA'} e não pode ser cadastrado.`,
                razao_social: result.razao_social
            });
        }

        res.json({
            valid: true,
            razao_social: result.razao_social,
            nome_fantasia: result.nome_fantasia || result.razao_social,
            cnpj: cnpj,
            situacao: result.situacao,
            cnae_codigo: result.cnae_codigo,
            cnae_descricao: result.cnae_descricao,
            email: result.email || '',
            website: result.website || '',
            receita_data: result.receita_data
        });
    } catch (err) {
        console.error('[CNPJ API] Erro no endpoint:', err.message);
        res.status(500).json({ error: 'Erro interno ao processar a validação do CNPJ.' });
    }
});

// GET /api/requisitos - Retorna a lista de perguntas e campos técnicos por segmento
app.get('/api/requisitos', (req, res) => {
    try {
        const fileContent = fs.readFileSync(path.join(__dirname, 'data', 'requisitos.json'), 'utf8');
        res.json(JSON.parse(fileContent));
    } catch (err) {
        res.status(500).json({ error: 'Erro ao carregar requisitos: ' + err.message });
    }
});

// GET /api/cambio - Proxy para consulta de cotações cambiais (AwesomeAPI)
app.get('/api/cambio', async (req, res) => {
    try {
        console.log('[CAMBIO API] Consultando AwesomeAPI...');
        const response = await fetch('https://economia.awesomeapi.com.br/last/USD-BRL,EUR-BRL,CNY-BRL');
        if (response.status === 200) {
            const data = await response.json();
            return res.json(data);
        } else {
            console.error(`[CAMBIO API] Erro ao consultar AwesomeAPI: status ${response.status}`);
            return res.status(response.status).json({ error: 'Erro ao consultar cotações externas.' });
        }
    } catch (err) {
        console.error('[CAMBIO API] Erro interno:', err.message);
        res.status(500).json({ error: 'Erro interno ao consultar cotação de câmbio.' });
    }
});

// GET /api/ncm/:codigo - Proxy para consulta de NCM (BrasilAPI)
app.get('/api/ncm/:codigo', authenticateToken, async (req, res) => {
    let { codigo } = req.params;
    codigo = codigo.replace(/\D/g, ''); // Limpa formatação

    if (codigo.length !== 8) {
        return res.status(400).json({ error: 'O código NCM deve conter exatamente 8 dígitos.' });
    }

    try {
        console.log(`[NCM API] Consultando BrasilAPI para NCM: ${codigo}`);
        const response = await fetch(`https://brasilapi.com.br/api/ncm/v1/${codigo}`);
        if (response.status === 200) {
            const data = await response.json();
            return res.json(data);
        } else if (response.status === 404) {
            return res.status(404).json({ error: 'Código NCM inexistente na base de dados.' });
        } else {
            console.error(`[NCM API] Erro ao consultar BrasilAPI: status ${response.status}`);
            return res.status(response.status).json({ error: 'Erro ao consultar NCM no servidor externo.' });
        }
    } catch (err) {
        console.error('[NCM API] Erro no endpoint:', err.message);
        res.status(500).json({ error: 'Erro interno ao processar a validação do NCM.' });
    }
});

// GET /api/ncm - Busca NCMs por termo/descrição ou código parcial (BrasilAPI)
app.get('/api/ncm', authenticateToken, async (req, res) => {
    const { search } = req.query;

    if (!search) {
        return res.status(400).json({ error: 'Parâmetro de busca não informado.' });
    }

    try {
        console.log(`[NCM API] Buscando NCMs por descrição/termo: ${search}`);
        const response = await fetch(`https://brasilapi.com.br/api/ncm/v1?search=${encodeURIComponent(search)}`);
        if (response.status === 200) {
            const data = await response.json();
            return res.json(data);
        } else {
            console.error(`[NCM API] Erro ao buscar NCMs no BrasilAPI: status ${response.status}`);
            return res.status(response.status).json({ error: 'Erro ao buscar NCM no servidor externo.' });
        }
    } catch (err) {
        console.error('[NCM API] Erro no endpoint de busca:', err.message);
        res.status(500).json({ error: 'Erro interno ao processar a busca do NCM.' });
    }
});

// GET /api/system-storage - Retorna o espaço de armazenamento utilizado e restante no disco persistente de 1 GB
app.get('/api/system-storage', authenticateToken, async (req, res) => {
    try {
        // Obter caminhos
        const dbDir = process.env.DATABASE_PATH ? path.dirname(process.env.DATABASE_PATH) : path.join(__dirname, 'data');
        const uploadsDir = UPLOADS_DIR;
        const backupsDir = path.join(dbDir, 'backups');

        // Calcular tamanho detalhado
        let totalUsedBytes = 0;
        let dbBytes = 0;
        let backupsBytes = 0;
        let uploadsBytes = 0;

        if (fs.existsSync(dbPath)) dbBytes = fs.statSync(dbPath).size;
        if (fs.existsSync(backupsDir)) backupsBytes = getDirectorySize(backupsDir);
        if (fs.existsSync(uploadsDir)) uploadsBytes = getDirectorySize(uploadsDir);

        if (process.env.DATABASE_PATH) {
            // Em produção (Render com disco persistente /data)
            const baseDataDir = path.dirname(process.env.DATABASE_PATH);
            const dataBackups = path.join(baseDataDir, 'backups');
            const dataUploads = path.join(baseDataDir, 'uploads');
            if (fs.existsSync(dataBackups)) backupsBytes = Math.max(backupsBytes, getDirectorySize(dataBackups));
            if (fs.existsSync(dataUploads)) uploadsBytes = Math.max(uploadsBytes, getDirectorySize(dataUploads));
            totalUsedBytes = getDirectorySize(baseDataDir);
        } else {
            totalUsedBytes = (fs.existsSync(dbDir) ? getDirectorySize(dbDir) : 0) + uploadsBytes;
        }

        // Definir o limite máximo do Render (1 GB)
        const limitBytes = 1 * 1024 * 1024 * 1024; // 1 GB
        const usagePercentage = ((totalUsedBytes / limitBytes) * 100).toFixed(2);

        res.json({
            usedBytes: totalUsedBytes,
            usedFormatted: (totalUsedBytes / (1024 * 1024)).toFixed(2) + ' MB',
            limitBytes: limitBytes,
            limitFormatted: '1.00 GB',
            usagePercentage: parseFloat(usagePercentage),
            warning: parseFloat(usagePercentage) > 80, // Alerta acima de 80%
            breakdown: {
                database: (dbBytes / (1024 * 1024)).toFixed(2) + ' MB',
                backups: (backupsBytes / (1024 * 1024)).toFixed(2) + ' MB',
                uploads: (uploadsBytes / (1024 * 1024)).toFixed(2) + ' MB'
            }
        });
    } catch (err) {
        console.error('[STORAGE API] Erro ao calcular espaço:', err.message);
        res.status(500).json({ error: 'Erro ao calcular espaço de armazenamento.' });
    }
});

// POST /api/system-storage/optimize - Executa VACUUM no SQLite, rotação de backups e faxina de uploads órfãos
app.post('/api/system-storage/optimize', authenticateToken, async (req, res) => {
    try {
        console.log('[STORAGE OPTIMIZE] Iniciando otimização completa do disco, backups e SQLite...');
        const dbDir = process.env.DATABASE_PATH ? path.dirname(process.env.DATABASE_PATH) : path.join(__dirname, 'data');
        const candidateBackupDirs = [
            path.join(dbDir, 'backups'),
            path.join(__dirname, 'data', 'backups')
        ];

        let removedBackupsCount = 0;
        let freedBackupBytes = 0;

        // 1. Limpeza e rotação de backups em todas as pastas conhecidas
        for (const bDir of candidateBackupDirs) {
            if (fs.existsSync(bDir)) {
                const files = fs.readdirSync(bDir);
                const backupEntries = files
                    .filter(f => f.startsWith('tecfag_mrp_backup_'))
                    .map(f => {
                        const fullP = path.join(bDir, f);
                        return { name: f, path: fullP, size: fs.statSync(fullP).size, isGz: f.endsWith('.gz'), time: fs.statSync(fullP).mtime };
                    });

                backupEntries.sort((a, b) => b.time - a.time); // mais novos primeiro

                // Manter apenas no máximo os 2 backups mais recentes
                if (backupEntries.length > 2) {
                    const toDelete = backupEntries.slice(2);
                    for (const b of toDelete) {
                        try {
                            fs.unlinkSync(b.path);
                            removedBackupsCount++;
                            freedBackupBytes += b.size;
                            console.log(`[STORAGE OPTIMIZE] Backup antigo excedente removido: ${b.name}`);
                        } catch(e) {}
                    }
                }

                // Compactar os 2 restantes se ainda forem .db brutos
                const remaining = backupEntries.slice(0, 2);
                for (const b of remaining) {
                    if (!b.isGz && fs.existsSync(b.path)) {
                        try {
                            const raw = fs.readFileSync(b.path);
                            const comp = zlib.gzipSync(raw);
                            const gzPath = b.path + '.gz';
                            fs.writeFileSync(gzPath, comp);
                            fs.unlinkSync(b.path);
                            freedBackupBytes += (raw.length - comp.length);
                            console.log(`[STORAGE OPTIMIZE] Backup comprimido retroativamente: ${b.name} -> ${b.name}.gz`);
                        } catch(e) {}
                    }
                }
            }
        }

        // 2. Limpeza de arquivos órfãos em uploads (não referenciados no banco e com mais de 6 horas)
        let removedOrphansCount = 0;
        let freedOrphanBytes = 0;
        const candidateUploadDirs = [
            UPLOADS_DIR,
            process.env.DATABASE_PATH ? path.join(path.dirname(process.env.DATABASE_PATH), 'uploads') : null
        ].filter(Boolean);

        const uniqueUploadDirs = [...new Set(candidateUploadDirs)];

        for (const uplDir of uniqueUploadDirs) {
            if (fs.existsSync(uplDir)) {
                const referencedFiles = new Set();
                const addPathToSet = (p) => {
                    if (!p) return;
                    const norm = path.basename(p.trim().replace(/\\/g, '/'));
                    if (norm) referencedFiles.add(norm.toLowerCase());
                };

                try {
                    const attRows = await dbAll('SELECT filePath FROM attachments WHERE filePath IS NOT NULL');
                    attRows.forEach(r => addPathToSet(r.filePath));
                } catch(e) {}

                try {
                    const comRows = await dbAll('SELECT attachmentPath FROM comments WHERE attachmentPath IS NOT NULL');
                    comRows.forEach(r => addPathToSet(r.attachmentPath));
                } catch(e) {}

                try {
                    const soRows = await dbAll('SELECT invoice_file_path, packing_list_file_path, bl_file_path FROM stock_orders');
                    soRows.forEach(r => {
                        addPathToSet(r.invoice_file_path);
                        addPathToSet(r.packing_list_file_path);
                        addPathToSet(r.bl_file_path);
                    });
                } catch(e) {}

                try {
                    const payRows = await dbAll('SELECT swift_file_path FROM stock_supplier_payments WHERE swift_file_path IS NOT NULL');
                    payRows.forEach(r => addPathToSet(r.swift_file_path));
                } catch(e) {}

                try {
                    const eadiRows = await dbAll('SELECT di_file_path FROM stock_eadi_clearances WHERE di_file_path IS NOT NULL');
                    eadiRows.forEach(r => addPathToSet(r.di_file_path));
                } catch(e) {}

                try {
                    const resRows = await dbAll('SELECT url FROM supplier_resources WHERE url IS NOT NULL');
                    resRows.forEach(r => addPathToSet(r.url));
                } catch(e) {}

                try {
                    const prjRows = await dbAll('SELECT setup_specs, checklist FROM projects WHERE setup_specs IS NOT NULL OR checklist IS NOT NULL');
                    prjRows.forEach(r => {
                        if (r.setup_specs) {
                            try {
                                const parsed = typeof r.setup_specs === 'string' ? JSON.parse(r.setup_specs) : r.setup_specs;
                                if (Array.isArray(parsed.especialFiles)) {
                                    parsed.especialFiles.forEach(f => {
                                        if (f && f.filePath) addPathToSet(f.filePath);
                                    });
                                }
                                if (Array.isArray(parsed.mediaFiles)) {
                                    parsed.mediaFiles.forEach(f => {
                                        if (f && f.filePath) addPathToSet(f.filePath);
                                    });
                                }
                                if (Array.isArray(parsed.variations)) {
                                    parsed.variations.forEach(v => {
                                        if (v && Array.isArray(v.attachments)) {
                                            v.attachments.forEach(f => {
                                                if (f && f.filePath) addPathToSet(f.filePath);
                                            });
                                        }
                                    });
                                }
                            } catch(e) {}
                        }
                        if (r.checklist) {
                            try {
                                const chkStr = typeof r.checklist === 'string' ? r.checklist : JSON.stringify(r.checklist);
                                const matches = chkStr.match(/uploads\/[^"'\\]+/g);
                                if (matches) {
                                    matches.forEach(m => addPathToSet(m));
                                }
                            } catch(e) {}
                        }
                    });
                } catch(e) {}

                const uploadFiles = fs.readdirSync(uplDir);
                const now = Date.now();
                const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

                for (const f of uploadFiles) {
                    const fullPath = path.join(uplDir, f);
                    try {
                        const stat = fs.statSync(fullPath);
                        if (stat.isFile()) {
                            if ((now - stat.mtimeMs > SIX_HOURS_MS) && !referencedFiles.has(f.toLowerCase())) {
                                fs.unlinkSync(fullPath);
                                removedOrphansCount++;
                                freedOrphanBytes += stat.size;
                                console.log(`[STORAGE OPTIMIZE] Arquivo órfão de upload removido: ${f} (${(stat.size / 1024).toFixed(1)} KB)`);
                            }
                        }
                    } catch(e) {}
                }
            }
        }

        // 3. Executar VACUUM no SQLite para devolver páginas vazias ao sistema de arquivos
        const dbSizeBefore = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
        await new Promise((resolve, reject) => {
            db.run('VACUUM', (err) => {
                if (err) {
                    console.error('[STORAGE OPTIMIZE] Erro ao rodar VACUUM:', err.message);
                    reject(err);
                } else {
                    console.log('[STORAGE OPTIMIZE] VACUUM concluído com sucesso no banco de dados!');
                    resolve();
                }
            });
        });
        const dbSizeAfter = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
        const freedFromVacuum = Math.max(0, dbSizeBefore - dbSizeAfter);

        // 4. Recalcular espaço final
        let totalUsedBytes = 0;
        if (process.env.DATABASE_PATH) {
            totalUsedBytes = getDirectorySize(path.dirname(process.env.DATABASE_PATH));
        } else {
            totalUsedBytes = (fs.existsSync(dbDir) ? getDirectorySize(dbDir) : 0) + (fs.existsSync(UPLOADS_DIR) ? getDirectorySize(UPLOADS_DIR) : 0);
        }
        const limitBytes = 1 * 1024 * 1024 * 1024;
        const usagePercentage = ((totalUsedBytes / limitBytes) * 100).toFixed(2);
        const totalFreedBytes = freedBackupBytes + freedOrphanBytes + freedFromVacuum;

        res.json({
            success: true,
            message: `Otimização concluída com sucesso! ${removedBackupsCount} backup(s) antigo(s) e ${removedOrphansCount} anexo(s) órfão(s) removido(s). Banco SQLite desfragmentado via VACUUM.`,
            freedBytes: totalFreedBytes,
            freedFormatted: (totalFreedBytes / (1024 * 1024)).toFixed(2) + ' MB',
            newUsagePct: parseFloat(usagePercentage),
            usedFormatted: (totalUsedBytes / (1024 * 1024)).toFixed(2) + ' MB'
        });
    } catch(err) {
        console.error('[STORAGE OPTIMIZE ERROR]:', err.message);
        res.status(500).json({ error: 'Erro durante otimização de disco: ' + err.message });
    }
});

// Middleware auxiliar para restringir rotas à Engenharia e Administradores
function restrictToEngineeringAndAdmin(req, res, next) {
    const role = req.user.role;
    if (role === 'ALL' || role === 'GERENTE' || role === 'ENGENHARIA') {
        next();
    } else {
        return res.status(403).json({ error: 'Acesso negado. Esta área é restrita para Engenharia e Administradores.' });
    }
}

// GET /api/supplier-resources - Retorna todos os recursos cadastrados (restrito a Admin/Engenharia)
app.get('/api/supplier-resources', authenticateToken, restrictToEngineeringAndAdmin, async (req, res) => {
    try {
        const rows = await dbAll('SELECT * FROM supplier_resources ORDER BY created_at DESC');
        res.json(rows);
    } catch (err) {
        console.error('[SUPPLIER API] Erro ao listar recursos:', err.message);
        res.status(500).json({ error: 'Erro ao listar recursos da biblioteca técnica.' });
    }
});

// Helper para converter link de compartilhamento do Google Drive em link de download direto
function convertDriveUrl(url) {
    try {
        if (url.includes('drive.google.com')) {
            let fileId = '';
            // Formato: /file/d/FILE_ID/view...
            if (url.includes('/file/d/')) {
                fileId = url.split('/file/d/')[1].split('/')[0];
            } 
            // Formato: ?id=FILE_ID
            else if (url.includes('?id=')) {
                fileId = url.split('?id=')[1].split('&')[0];
            }
            
            if (fileId) {
                return `https://drive.google.com/uc?export=download&id=${fileId}`;
            }
        }
    } catch (e) {
        console.error('[DRIVE CONVERTER] Erro ao converter URL:', e.message);
    }
    return url;
}

// Helper para fazer download de arquivos em memória (Buffer) de forma assíncrona
function downloadFile(url) {
    return new Promise((resolve, reject) => {
        const client = url.startsWith('https') ? https : http;
        
        // Configura user-agent para evitar bloqueios de alguns servidores
        const options = {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
            }
        };

        client.get(url, options, (res) => {
            // Lida com redirecionamentos (muito comum em encurtadores e downloads do Drive)
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                return downloadFile(res.headers.location).then(resolve).catch(reject);
            }

            if (res.statusCode !== 200) {
                return reject(new Error(`Falha ao baixar arquivo. Código HTTP: ${res.statusCode}`));
            }

            // SEGURANÇA: Limita tamanho do download para evitar estouro de memória no Render
            const contentLength = res.headers['content-length'];
            if (contentLength && parseInt(contentLength) > 15 * 1024 * 1024) {
                return reject(new Error(`Arquivo muito grande para limite de memória (${(parseInt(contentLength)/1024/1024).toFixed(1)}MB, máx 15MB)`));
            }

            const data = [];
            let totalBytes = 0;
            res.on('data', (chunk) => {
                totalBytes += chunk.length;
                if (totalBytes > 15 * 1024 * 1024) {
                    res.destroy(); // Interrompe a conexão
                    return reject(new Error('Tamanho máximo do arquivo excedido durante o download (máx 15MB)'));
                }
                data.push(chunk);
            });
            res.on('end', () => resolve(Buffer.concat(data)));
        }).on('error', (err) => reject(err));
    });
}

// Helper para extrair o ID de uma pasta do Google Drive a partir da URL
function extractFolderId(url) {
    try {
        const match = url.match(/\/folders\/([a-zA-Z0-9_-]{25,45})/);
        if (match && match[1]) {
            return match[1].trim();
        }
    } catch (e) {
        console.error('[FOLDER ID EXTRACTOR] Erro ao extrair ID de pasta:', e.message);
    }
    return null;
}

// Helper para listar arquivos PDF dentro de uma pasta do Google Drive usando a API v3
async function listFilesInFolder(folderId, apiKey) {
    const q = `'${folderId}' in parents and mimeType = 'application/pdf' and trashed = false`;
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&key=${apiKey}`;
    const response = await fetch(url);
    if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        const errMsg = errData.error ? errData.error.message : `HTTP status ${response.status}`;
        throw new Error(`Erro na API do Google Drive: ${errMsg}`);
    }
    const data = await response.json();
    return data.files || [];
}

async function seedSupplierResources() {
    // Resetar itens que ficaram travados em PROCESSING devido a reinicializações do servidor
    try {
        await dbRun("UPDATE supplier_resources SET extracted_text = 'PENDING' WHERE extracted_text = 'PROCESSING'");
        console.log('[WORKER] Itens travados em PROCESSING foram resetados para PENDING.');
    } catch (e) {
        console.error('[WORKER] Erro ao resetar itens PROCESSING no boot:', e.message);
    }

    const seedData = [
    {
        "supplier_name": "ANKE-YIMU",
        "machine_category": "GERAL",
        "title": "Linha de Contagem e Envase (ANKE-YIMU)",
        "url": "https://drive.google.com/file/d/1_QV7QBG5LKu9-xqb9kymxw9MmD0bSAvM/view?usp=sharing",
        "notes": "Catálogo de linhas de contagem, fracionamento e envase de cápsulas e comprimidos Yimu."
    },
    {
        "supplier_name": "HEADLY",
        "machine_category": "GERAL",
        "title": "Máquinas de Embalagem e Dosagem (HEADLY)",
        "url": "https://drive.google.com/file/d/14Hy3KyJRFimtMutRFnjxbkPF6AeKLMKm/view?usp=sharing",
        "notes": "Catálogo técnico de ensacadoras, empacotadoras e dosadores automáticos."
    },
    {
        "supplier_name": "VGOPACK",
        "machine_category": "GERAL",
        "title": "Máquinas de Embalar Cápsulas (VGOPACK)",
        "url": "https://drive.google.com/file/d/1GqmPfY3_f07AO9lAAs5B_dWWiNW37flk/view?usp=sharing",
        "notes": "Catálogo de máquinas de contagem de cápsulas, blisters e envase farmacêutico."
    },
    {
        "supplier_name": "Gurki",
        "machine_category": "GERAL",
        "title": "Robôs e Linhas de Embalagem (Gurki)",
        "url": "https://drive.google.com/file/d/1AD_-yc-D6e6a21bEvzaCGu49HpiIIFkI/view?usp=drive_link",
        "notes": "Linhas robóticas de final de linha, fechadoras de caixas e paletizadores Gurki."
    },
    {
        "supplier_name": "Yongsun",
        "machine_category": "GERAL",
        "title": "Máquinas de Arquear e Fitas (Yongsun)",
        "url": "https://drive.google.com/file/d/14CNyZDuA3rPmyaOUQ7JFO8mWMPsnOnbm/view?usp=drive_link",
        "notes": "Catálogo de fitas e arquear, arqueadoras semiautomáticas e automáticas Yongsun."
    },
    {
        "supplier_name": "AOLGE",
        "machine_category": "GERAL",
        "title": "Aolge Catalog.pdf",
        "url": "https://drive.google.com/file/d/15vbNawoOE4uMv_KEzpYvolhlSeofZ22J/view?usp=drive_link",
        "notes": "Catálogo do fornecedor AOLGE importado no lote em lote."
    },
    {
        "supplier_name": "YOUNA",
        "machine_category": "GERAL",
        "title": "YOUNA Catalogue.pdf",
        "url": "https://drive.google.com/file/d/1ufhNf4q9VzKyhr9F4NtBENjczunqpZ7O/view?usp=drive_link",
        "notes": "Catálogo do fornecedor YOUNA importado no lote em lote."
    },
    {
        "supplier_name": "ZHONGYLONG",
        "machine_category": "GERAL",
        "title": "Zhongylong numer 1.pdf",
        "url": "https://drive.google.com/file/d/1SzhAPrChlnWEMNqe_JjOwVjERlnbSnB4/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ZHONGYLONG importado no lote em lote."
    },
    {
        "supplier_name": "ZHONGYLONG",
        "machine_category": "GERAL",
        "title": "Zhongylong number 2.pdf",
        "url": "https://drive.google.com/file/d/17j5lbh2tJn0yiuAbNkrVWFn99wgtKItj/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ZHONGYLONG importado no lote em lote."
    },
    {
        "supplier_name": "XIAMEN",
        "machine_category": "GERAL",
        "title": "XIAMEN.pdf",
        "url": "https://drive.google.com/file/d/1ZY7mF4hgUcHGNfIMcso0ifqHU8jd4V6x/view?usp=drive_link",
        "notes": "Catálogo do fornecedor XIAMEN importado no lote em lote."
    },
    {
        "supplier_name": "HANGZHOU",
        "machine_category": "GERAL",
        "title": "HanGzhou multihead weigher and packing machine Series E-catalog20200618.pdf",
        "url": "https://drive.google.com/file/d/1KCNfYtztoEXkaOZm2J9FfHQCWOuWXt9-/view?usp=drive_link",
        "notes": "Catálogo do fornecedor HANGZHOU importado no lote em lote."
    },
    {
        "supplier_name": "RUIPACKING",
        "machine_category": "GERAL",
        "title": "RuiPacking.pdf",
        "url": "https://drive.google.com/file/d/19plWMUWl0wE7Cpw-d1oE0X1vMZ9gvCsx/view?usp=drive_link",
        "notes": "Catálogo do fornecedor RUIPACKING importado no lote em lote."
    },
    {
        "supplier_name": "NEOSPACK",
        "machine_category": "GERAL",
        "title": "NEOSPACK CATALOG(日英文版) 20230331 (日本).pdf",
        "url": "https://drive.google.com/file/d/1xiQ6K01m670pIghRKknq0UZjfATzDgaZ/view?usp=drive_link",
        "notes": "Catálogo do fornecedor NEOSPACK importado no lote em lote."
    },
    {
        "supplier_name": "DARIN",
        "machine_category": "GERAL",
        "title": "Darin pet 2026-01.pdf",
        "url": "https://drive.google.com/file/d/12QVJCFRg8OcyJ97RoHSpoRJFkJDv9B4X/view?usp=drive_link",
        "notes": "Catálogo do fornecedor DARIN importado no lote em lote."
    },
    {
        "supplier_name": "HONGCHAO",
        "machine_category": "GERAL",
        "title": "Product Brochure of Hongchao.pdf",
        "url": "https://drive.google.com/file/d/1kM1kl0JdxlzZPkLvUB6AEW_Ky1EF6G7U/view?usp=drive_link",
        "notes": "Catálogo do fornecedor HONGCHAO importado no lote em lote."
    },
    {
        "supplier_name": "Y & G",
        "machine_category": "GERAL",
        "title": "Y & G PACKING MACHINERY.pdf",
        "url": "https://drive.google.com/file/d/1drZU7Iy1MfqoLnFB_HiF72JIAKwuBJbM/view?usp=drive_link",
        "notes": "Catálogo do fornecedor Y & G importado no lote em lote."
    },
    {
        "supplier_name": "GZHMD",
        "machine_category": "GERAL",
        "title": "GZHMD machinery.pdf",
        "url": "https://drive.google.com/file/d/1aL2SyJJGYZnGJHCpyqjOzfT8DNEcGZvD/view?usp=drive_link",
        "notes": "Catálogo do fornecedor GZHMD importado no lote em lote."
    },
    {
        "supplier_name": "GZHMD",
        "machine_category": "GERAL",
        "title": "GZHMDCML.pdf",
        "url": "https://drive.google.com/file/d/1XApwT4-Qgj0G0W9W9XBtzMHQivkTg9IJ/view?usp=drive_link",
        "notes": "Catálogo do fornecedor GZHMD importado no lote em lote."
    },
    {
        "supplier_name": "HUALIAN",
        "machine_category": "GERAL",
        "title": "Hualian New Products.pdf",
        "url": "https://drive.google.com/file/d/1mYgv9LOnjdjzz4Ei9GwT0hXCgIUXb9FI/view?usp=drive_link",
        "notes": "Catálogo do fornecedor HUALIAN importado no lote em lote."
    },
    {
        "supplier_name": "HAOMINGDA",
        "machine_category": "GERAL",
        "title": "Haomingda catalogue.pdf",
        "url": "https://drive.google.com/file/d/1PB-Ilzyf_Tb9Qz33vvPNJ_vdTVKrzFdT/view?usp=drive_link",
        "notes": "Catálogo do fornecedor HAOMINGDA importado no lote em lote."
    },
    {
        "supplier_name": "HAITE",
        "machine_category": "GERAL",
        "title": "Haite.pdf",
        "url": "https://drive.google.com/file/d/1bPT-Ola__Cw5H6kL9Vg98mK2zGld7cQd/view?usp=drive_link",
        "notes": "Catálogo do fornecedor HAITE importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "ISG Link catalogues-cataloghi.docx",
        "url": "https://drive.google.com/file/d/1LiNv06mx4KEWLSkvoHHerUCqiUIW2nrJ/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "ISG POF microperforated price list ISG Pack 2018.pdf",
        "url": "https://drive.google.com/file/d/1pyPBIYPBWkqeM68U2Q7IFM5tmRaDN4nU/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "Pof price list ISG Pack 2018.pdf",
        "url": "https://drive.google.com/file/d/1z7qyjUs1y8yUgtyoMnAaNGxAFQM8UOzJ/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "ISG Stretch wrapping machines price list ISG Pack 2018 (1).pdf",
        "url": "https://drive.google.com/file/d/1qHMI2oZbAxup5gPh3ginAJs3EM31DPWi/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "ISG Strapping tools price list ISG Pack 2018.pdf",
        "url": "https://drive.google.com/file/d/1t-6RLlGyimltaMvBEF7jLfgFC0QpKybU/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "ISG Shrink machines price list ISG Pack 2018.pdf",
        "url": "https://drive.google.com/file/d/1c-7WUB9yqoo6b8h2LOjLCmt8SX7fZ_ry/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "Horizontal flowpack price list ISG Pack 2018.pdf",
        "url": "https://drive.google.com/file/d/1-1SQ7n0eGgc5BqtoYzmp8QGX7CYyrUEe/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "ISG Banding machines price list Pack 2018.pdf",
        "url": "https://drive.google.com/file/d/1AAp-s3p-i1Ps_Ad2vjWCInAM673_z-UX/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "ISG Stretch wrapping machines price list ISG Pack 2018.pdf",
        "url": "https://drive.google.com/file/d/17FUJJEI73GNpiwIvGuLMrQfaRORigwG6/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "ISGCarton sealers price list ISG Pack 2018.pdf",
        "url": "https://drive.google.com/file/d/1k1lC9d9mRctic5_aB0C0NILgiHKpawXE/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "ISG Case erectors price list ISG Pack 2018.pdf",
        "url": "https://drive.google.com/file/d/1Qh46t0v6BxNo4wFdV74LotDtkih-Ghhy/view?usp=sharing",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "ISG",
        "machine_category": "GERAL",
        "title": "ISG Pack 2018.pdf",
        "url": "https://drive.google.com/file/d/1XAa1zGVeLXfyH2Berraq2SMLWe_mCzhZ/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ISG importado no lote em lote."
    },
    {
        "supplier_name": "HOFEN",
        "machine_category": "GERAL",
        "title": "HOFEN.pdf",
        "url": "https://drive.google.com/file/d/1iZWDvGF6Mtr60qGqsCKrx7_421Itr-dZ/view?usp=drive_link",
        "notes": "Catálogo do fornecedor HOFEN importado no lote em lote."
    },
    {
        "supplier_name": "UBPACK",
        "machine_category": "GERAL",
        "title": "Quotation_ubpack_20230707.xls",
        "url": "https://drive.google.com/file/d/1UlbM2wM1BCjKx0E7xSZaHNXHDrBTXHRu/view?usp=drive_link",
        "notes": "Catálogo do fornecedor UBPACK importado no lote em lote."
    },
    {
        "supplier_name": "MEENJET",
        "machine_category": "GERAL",
        "title": "Meenjet Laser Marking-Catalog.pdf",
        "url": "https://drive.google.com/file/d/1mabCpfG6dKdC3Mp7cavWolMLJWdUql3X/view?usp=drive_link",
        "notes": "Catálogo do fornecedor MEENJET importado no lote em lote."
    },
    {
        "supplier_name": "MEENJET",
        "machine_category": "GERAL",
        "title": "Meenjet TIJ-CATALOG.pdf",
        "url": "https://drive.google.com/file/d/1FrWqjSWM8s637P24iVVoaCRR3I-cNDYZ/view?usp=drive_link",
        "notes": "Catálogo do fornecedor MEENJET importado no lote em lote."
    },
    {
        "supplier_name": "MEENJET",
        "machine_category": "GERAL",
        "title": "Meenjet Laser-Agent-Price-P.pdf",
        "url": "https://drive.google.com/file/d/1Iw5rJtHoKnNwK5W-uCvf6WjL3RniAIvJ/view?usp=drive_link",
        "notes": "Catálogo do fornecedor MEENJET importado no lote em lote."
    },
    {
        "supplier_name": "SHISHA",
        "machine_category": "GERAL",
        "title": "SHISHAcatalog.pdf",
        "url": "https://drive.google.com/file/d/1YB0E3whEetTpJRTeb62AZ-D80YYDMLnF/view?usp=drive_link",
        "notes": "Catálogo do fornecedor SHISHA importado no lote em lote."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Catalogue-Sheet Feeding Paper bag making Machine.pptx",
        "url": "https://drive.google.com/file/d/1Vzozef8F9EJmh3vXxpC38rdy3Kd8Hlye/view?usp=drive_link",
        "notes": "Catálogo do fornecedor GERAL importado no lote em lote."
    },
    {
        "supplier_name": "URBAN",
        "machine_category": "GERAL",
        "title": "URBAN2.pdf",
        "url": "https://drive.google.com/file/d/1XZ8IAohKYHO6neJYXCQK_q9rlfTp4Uwv/view?usp=drive_link",
        "notes": "Catálogo do fornecedor URBAN importado no lote em lote."
    },
    {
        "supplier_name": "LISON",
        "machine_category": "GERAL",
        "title": "Lison .pdf",
        "url": "https://drive.google.com/file/d/1QBqOw4ShpQb4-WOcenPGzz7iQS6AarYa/view?usp=drive_link",
        "notes": "Catálogo do fornecedor LISON importado no lote em lote."
    },
    {
        "supplier_name": "ANBO",
        "machine_category": "GERAL",
        "title": "Anbo Machinery.pdf",
        "url": "https://drive.google.com/file/d/1WHUDegv3MHidahbMjfrOOiEyWEj7Suhf/view?usp=drive_link",
        "notes": "Catálogo do fornecedor ANBO importado no lote em lote."
    },
    {
        "supplier_name": "JOIE",
        "machine_category": "GERAL",
        "title": "JOIE.pdf",
        "url": "https://drive.google.com/file/d/1ql_PNN-Gx2cJDjTT7vYzj8mDQ9KhZ09c/view?usp=drive_link",
        "notes": "Catálogo do fornecedor JOIE importado no lote em lote."
    },
    {
        "supplier_name": "KITECH",
        "machine_category": "GERAL",
        "title": "Kitech2.pdf",
        "url": "https://drive.google.com/file/d/13KqsEG6gyre37_XZBQnKl5cxhNwumQMG/view?usp=drive_link",
        "notes": "Catálogo do fornecedor KITECH importado no lote em lote."
    },
    {
        "supplier_name": "KITECH",
        "machine_category": "GERAL",
        "title": "Kitech.pdf",
        "url": "https://drive.google.com/file/d/13_kCwgBCCNjcMslaUA8BCuGpvpSrN1jp/view?usp=drive_link",
        "notes": "Catálogo do fornecedor KITECH importado no lote em lote."
    },
    {
        "supplier_name": "KENWEI",
        "machine_category": "GERAL",
        "title": "KENWEI.pdf",
        "url": "https://drive.google.com/file/d/1N8_H3IPY_TEKztOFBLktkkW7grci61ys/view?usp=drive_link",
        "notes": "Catálogo do fornecedor KENWEI importado no lote em lote."
    },
    {
        "supplier_name": "KENWEI",
        "machine_category": "GERAL",
        "title": "Kenwei .pdf",
        "url": "https://drive.google.com/file/d/1rRAk-Jv18YNyWw-6lgwNaP-Dcvwv5DVC/view?usp=drive_link",
        "notes": "Catálogo do fornecedor KENWEI importado no lote em lote."
    },
    {
        "supplier_name": "TENGZHUO",
        "machine_category": "GERAL",
        "title": "TengZhuo.pdf",
        "url": "https://drive.google.com/file/d/1Szg0JEUS0v6GFgQlk_800Q5Q547MxeQO/view?usp=drive_link",
        "notes": "Catálogo do fornecedor TENGZHUO importado no lote em lote."
    },
    {
        "supplier_name": "INK JET",
        "machine_category": "GERAL",
        "title": "INK JETs.pdf",
        "url": "https://drive.google.com/file/d/1P1WhQMO_iniXPJbyT542ZjLuunoQGKAS/view?usp=sharing",
        "notes": "Catálogo do fornecedor INK JET importado no lote em lote."
    },
    {
        "supplier_name": "URBAN",
        "machine_category": "GERAL",
        "title": "URBAN-2023.pdf",
        "url": "https://drive.google.com/file/d/1fhMczI4YZJlh9frRZ7Rw9zc6i_oSEvaj/view?usp=drive_link",
        "notes": "Catálogo do fornecedor URBAN importado no lote em lote."
    },
    {
        "supplier_name": "JWIN",
        "machine_category": "GERAL",
        "title": "JWIN.pdf",
        "url": "https://drive.google.com/file/d/17Y-rZKhUHQk8WLapW976wtvKd9B3cmzu/view?usp=drive_link",
        "notes": "Catálogo do fornecedor JWIN importado no lote em lote."
    },
    {
        "supplier_name": "SUNRISEPACK",
        "machine_category": "GERAL",
        "title": "Sunrisepack.pdf",
        "url": "https://drive.google.com/file/d/1lCLLLjqeAgwyShrUITs8MtH3sKD0LSwl/view?usp=drive_link",
        "notes": "Catálogo do fornecedor SUNRISEPACK importado no lote em lote."
    },
    {
        "supplier_name": "GURKI",
        "machine_category": "GERAL",
        "title": "GURKI CATALOGUE.pdf",
        "url": "https://drive.google.com/file/d/1AKeRGGcwPELUROR3SMMe2lJSrchzC-Av/view?usp=drive_link",
        "notes": "Catálogo do fornecedor GURKI importado no lote em lote."
    },
    {
        "supplier_name": "HAIZHOU",
        "machine_category": "GERAL",
        "title": "Haizhou Catalogo 2024.pdf",
        "url": "https://drive.google.com/file/d/1Ga3-k3mSqspF2DkdV4IH_scpViylEA9F/view?usp=drive_link",
        "notes": "Catálogo do fornecedor HAIZHOU importado no lote em lote."
    },
    {
        "supplier_name": "AOLGE",
        "machine_category": "GERAL",
        "title": "Aolge Catalogue.pdf",
        "url": "https://drive.google.com/file/d/1ZaPRmrYWTlL-B8SemSMdw4oCCZiZ3X_D/view?usp=sharing",
        "notes": "Catálogo do fornecedor AOLGE."
    },
    {
        "supplier_name": "VISCOUNT",
        "machine_category": "GERAL",
        "title": "VisCount Technology.pdf",
        "url": "https://drive.google.com/file/d/18lq-B6vjE7pWGTTJ8ZCF-nMbbsLznp3-/view?usp=drive_link",
        "notes": "Catálogo do fornecedor VISCOUNT."
    },
    {
        "supplier_name": "COSO",
        "machine_category": "GERAL",
        "title": "COSO ELETRONIC TECH.pdf",
        "url": "https://drive.google.com/file/d/1MDq7CzeA6iziOpPWLtAvwlYSpADVdHcH/view?usp=drive_link",
        "notes": "Catálogo do fornecedor COSO."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Comprehensive Promotion Plan for New Products.pdf",
        "url": "https://drive.google.com/file/d/1HY_T_rm8PcL-KPIOqHgl6XWzwtdBHVBZ/view?usp=drive_link",
        "notes": "Catálogo de novos produtos gerais."
    },
    {
        "supplier_name": "FUBO",
        "machine_category": "GERAL",
        "title": "FUBO Machinery catalog.pdf",
        "url": "https://drive.google.com/file/d/1-B8rzFP7Q7YChlV_dFalW7zWhkclhhe9/view?usp=drive_link",
        "notes": "Catálogo do fornecedor FUBO."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "General_Catalog(English)_8page.pdf",
        "url": "https://drive.google.com/file/d/10_obTj_DlggGRlYHzB34WWY4zkHIQ3lr/view?usp=drive_link",
        "notes": "Catálogo Geral de Catálogo."
    },
    {
        "supplier_name": "RAMAC",
        "machine_category": "GERAL",
        "title": "RAMAC_LM-Series_ita-eng_2022_WEB.pdf",
        "url": "https://drive.google.com/file/d/1E0M_rP3NUGJ1Jf10Yh2m49L1SsVmrpjp/view?usp=drive_link",
        "notes": "Catálogo de ensacadoras/contadoras Ramac."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "catalog .pdf",
        "url": "https://drive.google.com/file/d/1E0J1KhztyHeXorE4n3dOb48_HOGdD3mt/view?usp=drive_link",
        "notes": "Catálogo Geral."
    },
    {
        "supplier_name": "DONGFENG",
        "machine_category": "GERAL",
        "title": "DONGFENG.pdf",
        "url": "https://drive.google.com/file/d/1Rzen9v3t_-fd-99gHqYLL6Ra_4zBqUSG/view?usp=drive_link",
        "notes": "Catálogo do fornecedor DONGFENG."
    },
    {
        "supplier_name": "HUIYU",
        "machine_category": "GERAL",
        "title": "BOMBAS PERISTALTICAScatalog of Huiyu fluid.pdf",
        "url": "https://drive.google.com/file/d/1dj4f0yfOUR8Y1ttUqUx6J1Aikj627JjH/view?usp=drive_link",
        "notes": "Catálogo de bombas peristálticas Huiyu Fluid."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo.docx",
        "url": "https://drive.google.com/file/d/1_Eu6P5Z0xAADm4m0POgnjdCaff0iBjfo/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "preço.docx",
        "url": "https://drive.google.com/file/d/1P8plVYZ6MMaau_QFI4qJ1z-ZCmXEff5f/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "PI-OY20260529.pdf",
        "url": "https://drive.google.com/file/d/1SpPvFuLki__F1G2WoqbocgKHgqDX_ZuF/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "þô»ÞÂè-ÚçìÚçÅÚÇëÕê½µ£║CW30kÞï▒µûç.pdf",
        "url": "https://drive.google.com/file/d/15RQvgkL2PEl8IeMxwyTIeajvkuTHbDaF/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "CW400 260528 (1).pdf",
        "url": "https://drive.google.com/file/d/1CVdOAeAQTiITwknhXqIChLS8LfdYGGlK/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation of NG-709 Conveyor Belt Checkweigher Machine.pdf",
        "url": "https://drive.google.com/file/d/1CwYzon_pbE-XiQBSsyuHWxos19BCKsYt/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZL-4019 Check Weigher(400mm).pdf",
        "url": "https://drive.google.com/file/d/1MPAMlzWXkK6yUODDUXSTIaVVoBqyzIev/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation  of Cereal  Bar Making Machine Processing_Machine.pdf",
        "url": "https://drive.google.com/file/d/1WRRzOmbhRJ43Rb5nGgkjC4TBncTX5AR6/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "HONGCHAO",
        "machine_category": "GERAL",
        "title": "Quotation on 2026.05.13´╝êvibratory bowl feeder for plastic spoons) Hongchao Automation.pdf",
        "url": "https://drive.google.com/file/d/1o-Vxe1JjOFNzoK7HZOSMGjsuUzrd1d8x/view?usp=sharing",
        "notes": "Cotação comercial do fornecedor HONGCHAO."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "TCJ0815.B.4  Autoclave Industrial Retort.docx",
        "url": "https://drive.google.com/file/d/1mwGjHPv50n-HaF9ME3qAMjQ8lgamapvH/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "TC12-3.6 Autoclave Industrial Retort .docx",
        "url": "https://drive.google.com/file/d/1ZmFb2F0DCt3cWfnJ-qmV5PEzeBsjbanl/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "PLJ0815.B.4 retort quotation - 0415.pdf",
        "url": "https://drive.google.com/file/d/1svdQ8jtSrGYffCEabQbwLXarYZuK0pCK/view?usp=sharing",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "PL12-3.6 retort quotation - 0415.pdf",
        "url": "https://drive.google.com/file/d/1Uh_3EuU6aT-T0kXeK5bbFkITJco2ijLI/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "EW300-4000g.docx",
        "url": "https://drive.google.com/file/d/1ZjTcvCQ1vexWjZzArnkgJrxO8iStDrLm/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation-Weight checker.doc",
        "url": "https://drive.google.com/file/d/1yAzc-OSc88BWBfW48AiAPUzwTe_dpI5i/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "QHB",
        "machine_category": "GERAL",
        "title": "Offer-QHB-600 Fully Automatic Hard Soft Biscuit Prodcution line with Gas tunnel oven+3+2Sandwich Machine+Chocolate Enrober+Metal Detector.pdf",
        "url": "https://drive.google.com/file/d/13Lzzw4D85jK-BJG5EZu4BPpQy1Kuh8sf/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor QHB."
    },
    {
        "supplier_name": "HANYUAN",
        "machine_category": "GERAL",
        "title": "HY-Quotation of the Energy Bar Production Line-HANYUAN MACHINERY(20230703).pdf",
        "url": "https://drive.google.com/file/d/1LXqverZkOzH-0tpIcDMtf2Uoq3S0ZxCl/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor HANYUAN."
    },
    {
        "supplier_name": "HANYUAN",
        "machine_category": "GERAL",
        "title": "Quotation of HY-Automatic Protein Bar with Chocolate Coating Production LineÒÇÉHanyuan MachineryÒÇæ.pdf",
        "url": "https://drive.google.com/file/d/1mQ1D0hT6S1zwrMMwpQxbCs9KJDPo4GxQ/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor HANYUAN."
    },
    {
        "supplier_name": "ZPTF",
        "machine_category": "GERAL",
        "title": "(U02B250528)Quotation of ZPTF550 -76MM-200g.pdf",
        "url": "https://drive.google.com/file/d/1-wdC3FFQErQpuw6ugyO2RFNIy2if3iKw/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor ZPTF."
    },
    {
        "supplier_name": "HANYUAN",
        "machine_category": "GERAL",
        "title": "How to choose different cereal bar production protein bar line(Hanyuan Machinery).pdf",
        "url": "https://drive.google.com/file/d/1mUSIkbKU3RvSaaP5Wgc7j4JGKstcfb8D/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor HANYUAN."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation Of Temp Humidity Chamber(408L). date250507.pdf",
        "url": "https://drive.google.com/file/d/13oZHNwW5cw8EbdbHuzIqAT0MWr6kKYB5/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "0626-Quotation for Automatic nutrition bar.xls",
        "url": "https://drive.google.com/file/d/1tX3jz4lVCLJrHJkoJW5nVI991jGp47nz/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Amassador.docx",
        "url": "https://drive.google.com/file/d/1aRSeinoAAwctc9hdC283KWCZOwRb6mgi/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Sistema de embalagem automatico.docx",
        "url": "https://drive.google.com/file/d/1FGnGTKYezbTSN3Z5q90XUrPK6Xxubgel/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cópia de (U02B25)Quotation of 6-head extrusion molding and cutting.xlsx",
        "url": "https://drive.google.com/file/d/1CzVhXjvbJQd4oUaIGZ1MrIZux2QSUA-e/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotação.xlsx",
        "url": "https://drive.google.com/file/d/1tXJyle1gSDBI0UiMItuouKr59rtyDSi3/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "UBM",
        "machine_category": "GERAL",
        "title": "UBM550.xlsx",
        "url": "https://drive.google.com/file/d/1Gviq3DhpQ0GvMlpXVtqXKqVyX2wQgk6E/view",
        "notes": "Catálogo técnico do fornecedor UBM."
    },
    {
        "supplier_name": "UBM",
        "machine_category": "GERAL",
        "title": "2023Nov-Quotation of UBM420-31D.docx",
        "url": "https://drive.google.com/file/d/1_QJSjPBf6UjDJ5dmrGj4DbmYAs3GHvUy/view",
        "notes": "Cotação comercial do fornecedor UBM."
    },
    {
        "supplier_name": "UBM",
        "machine_category": "GERAL",
        "title": "2023Nov-Quotation of UBM550-39D.docx",
        "url": "https://drive.google.com/file/d/1NW5ULPLbjxMw81G-_IipMfUyJFfZdnTJ/view",
        "notes": "Cotação comercial do fornecedor UBM."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZP9-Tablet Press Machine Quotation ZP-9B.pdf",
        "url": "https://drive.google.com/file/d/1_ZHmjSijN7jMe0y5OgVslMLtkPBgCiaY/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2023Apr-Quotation of cookie machine.pdf",
        "url": "https://drive.google.com/file/d/1aeYBOHHKkWRUML0B7wykVk8b9KKVwZVY/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "cookie machine.pdf",
        "url": "https://drive.google.com/file/d/16sZxnouZEqFVSNjMnaRu_wH89EF-Z8xZ/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZP420-27 Model effervescent tablet press machine catalogue.pdf",
        "url": "https://drive.google.com/file/d/12FuiqPJ5j4QVnS6G1_RhJ1KOquzE1aLP/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Informações e preço.docx",
        "url": "https://drive.google.com/file/d/1UYolESmeNpkv3WinPjTEV2n0P9rUwdRs/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZP-25 Rotary effervescent tablet press machine catalouge.pdf",
        "url": "https://drive.google.com/file/d/12Cwn3tYnSexhVd5FzpefqUIA9DHC2kAb/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "´╝║´╝░´╝¬´╝ì´╝ö Intelligent Four-function Tablet Tester catalogue.pdf",
        "url": "https://drive.google.com/file/d/1bw5o_rM7RVq19EqFP1J4gVmtu6XtAWcg/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºos.docx",
        "url": "https://drive.google.com/file/d/1ytSGvMoiFM-gguab3jve2RqGStLn_Oy4/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DP-12(50) single punch tablet press machine.doc",
        "url": "https://drive.google.com/file/d/15LzMTPBBMMGWxE9kpfR1g9n_mj5LDSNH/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "tablet deduster(downhill and uphill type).pdf",
        "url": "https://drive.google.com/file/d/16zWLMOxkUN8gwk7In9I6SS3-hOUYBIvz/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2_GZPK-26(Vacuum´╝îUphill/Downhill,Metal Detector´╝ë.pdf",
        "url": "https://drive.google.com/file/d/1lY8kvC_sNEzkX7ScAQZDhneJJhqs30yN/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotação do e-mail.pdf",
        "url": "https://drive.google.com/file/d/1jLsyuKcLVqPN9MngXyDiwiTOAhVnDGhG/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "GZPK370-26 Model Automatic high-speed tablet press machine catalogue.pdf",
        "url": "https://drive.google.com/file/d/1uTwejZVPaNgLdBR-na4xN9Ob4qPM4WKz/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "0809-Cereal bar line quotation.pdf",
        "url": "https://drive.google.com/file/d/1Zc7o9xQkE9atYiBvYgfHNKfyx6PIb96L/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Informações Gerais e preço.docx",
        "url": "https://drive.google.com/file/d/1Plqx6_mlh7wAeTCIIHvwpOdkRGBcOU95/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "DGR",
        "machine_category": "GERAL",
        "title": "DGR-F2 Rotary type coffee capsule filling and sealing machine catalouge.pdf",
        "url": "https://drive.google.com/file/d/105GGlv6ek8ovOkewTiCRMYV_n2D710Jw/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor DGR."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo em 25-03-2021.docx",
        "url": "https://drive.google.com/file/d/1pdL9Ee4Zd3kGdmAJDTWGf-AhCvp2F7bw/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "WQ",
        "machine_category": "GERAL",
        "title": "WQ-500 NON WOVEN APRON MAKING MACHINE Catalogue.pdf",
        "url": "https://drive.google.com/file/d/1OefNFnqaXMoqAgy9JdkcolgJ_XgBg8G3/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor WQ."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZPW-17 special.pdf",
        "url": "https://drive.google.com/file/d/1qNAk2zSmT01D-XDhIAjzusuPinKz4BnF/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "GZPW23D machine details.pdf",
        "url": "https://drive.google.com/file/d/1KAf-a1iF-_aQMzTBEnI11Um1p7HEjRto/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZPT420 27D Effercent tablet press machine catalogue.doc",
        "url": "https://drive.google.com/file/d/1ZYEFpJ00_xTR3Pv6o4X7Rhuh2pMc7i3M/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotação.docx",
        "url": "https://drive.google.com/file/d/1DfoyB21I7S65fZm20fIY2yNLbYG79jXK/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YD-188 Drip Coffee and Tea Bag Packing Machine.pdf",
        "url": "https://drive.google.com/file/d/1910yrinllYNrgyE8lyw8HkXFvyMNQ5J2/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZPT420-31D Rotary tablet press machine catalogue.pdf",
        "url": "https://drive.google.com/file/d/1V3Mwf-s1dpGgxriA7QLHM8sLBPNIiIMo/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Assistant device for automatic capsule filling machine.pdf",
        "url": "https://drive.google.com/file/d/1V33kksr_pN4DdKZ6xdM605RSrUFCASHH/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZP5 7 9 11 Rotary tablet press machine.pdf",
        "url": "https://drive.google.com/file/d/119A8Ho2x7ckn88TIGfRS6SK6EsvSf5r0/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZPT-15D(╬ª226).pdf",
        "url": "https://drive.google.com/file/d/1ONAJzIL2EzfeOVPnDjPl8V5FQ6gy25UJ/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZPT15D and ZPT29D ROTARY TABLET PRESS.doc",
        "url": "https://drive.google.com/file/d/1c8PoIuEaq6buEPy8kBOyd15VV6fZl654/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZPT39D Rotary tablet press machine catalogue.pdf",
        "url": "https://drive.google.com/file/d/1Dad6gz-5gTUwbvhvyeSWTMtEB56ZaLFb/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZP420-(23D)(25D) EFFERVESCENT TABLET ROTARY.DOC",
        "url": "https://drive.google.com/file/d/1AvjZUsCh5hSLERfQBHWmT28fV1hV3F8B/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "TDP",
        "machine_category": "GERAL",
        "title": "TDP series single punch tablet press machine with CE certificate.pdf",
        "url": "https://drive.google.com/file/d/14N7RyuygvtA3X5ZndnC2n_vU85cQTrYz/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor TDP."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "20260626-C8-202 Quotation for an Integrated System Single-Station Bag-Feeding Machine Paired with an Oversized 2-Bucket Linear Weigher (1).doc",
        "url": "https://drive.google.com/file/d/1ghK7TXACR8CBUSMLVMTqtJS_FYOSo8IZ/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2026-0626 Quotation 1 Bowl Counting And Desiccant Bag Feeding Packing Machine.pdf",
        "url": "https://drive.google.com/file/d/14qZI_v2qgBN3UI6h0hrg7rdagIJcvoBb/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "AFPP300Y2 - EMPACOTADORA .pdf",
        "url": "https://drive.google.com/file/d/1cl2xLq2kKqSIZ11flhuI3ZT957Hgf5sx/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "4 vias stick Quotation20260417-11.pdf",
        "url": "https://drive.google.com/file/d/1K3GQvCOhCfS5QAPeOczBCzb8Um4RPSd3/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "AFPP-280BK-4 - 4 vias stick Quotation20260417-1.pdf",
        "url": "https://drive.google.com/file/d/1Qsic3NLDb5uoUAsb2HXiLP3F3BxrqMk1/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation of DS-1020AZ pellet packing machine from Dession Rita(2026.05.26).pdf",
        "url": "https://drive.google.com/file/d/1MTt-9bzkPF6OnvATOzitJVlHed09kl0b/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "D-160 envasadora de liquidos automatica para sacos pre formados.pdf",
        "url": "https://drive.google.com/file/d/14X-pzACGmL03nALSzzaqmTp2vPREuQEo/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2026-0521 Quotation of 2 Bowls Tablets Counting Packing Machine (1).pdf",
        "url": "https://drive.google.com/file/d/1xUGFNAGPkr3UNISHBz2YE0p6bRgmXJ8T/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "15-20KG Wood Pallets Packing Solution- Inclined conveyor+1200 VFFS +2 heads linear weigher.pdf",
        "url": "https://drive.google.com/file/d/1o7D_ict8L70pV27VosSZ08Z_DZnIkIeP/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "AFPP620G - .pdf",
        "url": "https://drive.google.com/file/d/1xuCeIcKRFEFF70DZqYVAkE0HnsVYdf02/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "KL-300I Double feeder Lollipop Automatic Sachet Packing Machine. quotation list. 260507.pdf",
        "url": "https://drive.google.com/file/d/1IvTBNZ3ca-zxw_e1apK84eLNMGFZO9Ho/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "AFPP720DH-6 EMPACOTADORA .pdf",
        "url": "https://drive.google.com/file/d/1K9faeaPeae4NMGKNk97bGtKlJRpuKeiU/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo filme- sacos express packing.docx",
        "url": "https://drive.google.com/file/d/11QdhqfO_NN95G3uI86_9ImpCVxt4KjUe/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "LOGIPACK - express packing machine.pdf",
        "url": "https://drive.google.com/file/d/1eEQ28icBDPKHOSrj2zdCPLnQKf_u5pm8/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "LOGIPACK -Quotation-Express Packing Machine.doc",
        "url": "https://drive.google.com/file/d/1JHDHIJxOioKR0rD-y2BJYqcCpUh9XiaC/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "KENWEI",
        "machine_category": "GERAL",
        "title": "Quotation List - KENWEI.pdf",
        "url": "https://drive.google.com/file/d/1NmnvPL8WiopaA0vNlqOmhUyOePp2J4Aw/view?usp=sharing",
        "notes": "Cotação comercial do fornecedor KENWEI."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "1_The quotation of GH240BF powder packing machine - .doc",
        "url": "https://drive.google.com/file/d/1PZ3GLsr47CMBfyJvL410NOBhJYpPuSQx/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Powder Back-sealing bag packing machine - Auger feeder (1).pdf",
        "url": "https://drive.google.com/file/d/1vCajFiqZsaZos237BN5GkRfNWbqMIzWE/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation20260301-2 Update.pdf",
        "url": "https://drive.google.com/file/d/1lvHgE1aYxSnOR1y-gsAPBN64T5YnNpjZ/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation20260301-3 Update.pdf",
        "url": "https://drive.google.com/file/d/18jazElD_I76XgoGXpAi2_QmrzQJEcYXG/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "AFPP-960DH-8.pdf",
        "url": "https://drive.google.com/file/d/1FxE_jzOJ0u1aYHEk5k7za_rx5j5K8Q0K/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SED-T16SP Gummy Counting Machine.pdf",
        "url": "https://drive.google.com/file/d/15pZAoiUQuiTEakOBz-_qjQ4_5UI7WCvV/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation-SR-FSF900D 4 line 4 side sealing machine 2026.01.14.pdf",
        "url": "https://drive.google.com/file/d/1_hzXJAQkwVizkGUZO4_Ed894_8tzTkV_/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation-SR-FSF900T 6 line stick pack machine 2026.01.14.pdf",
        "url": "https://drive.google.com/file/d/1u3semptWvbaW941mPVvhl31-fPxGOGcR/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation-SR-FSF900T 4 line stick pack machine 2026.01.14.pdf",
        "url": "https://drive.google.com/file/d/1U3VH8PaQAlhRwpp3XszibZupHSnITWOM/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation 2 lines -SR-FSF300T-2026.01.29.pdf",
        "url": "https://drive.google.com/file/d/14B8V4spkDZhmF0aZmffxJUt9J7vA02Wj/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Info.docx",
        "url": "https://drive.google.com/file/d/1fqniRKOL4bTeJdaAsGtUjxeXnb7dIR9M/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote-Tecfag-260203 (1).pdf",
        "url": "https://drive.google.com/file/d/16OUZR6NX0SMG798xC_bdp_XyrwXPDWYi/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2026T020201.pdf",
        "url": "https://drive.google.com/file/d/1FEfkRkx6b8qauMU6Eeil7orFQzXvFOQS/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "paper printing cost.docx",
        "url": "https://drive.google.com/file/d/116pDHGD_Kof9tHNxa0GJsrxkQlxP1GZV/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotação.pdf",
        "url": "https://drive.google.com/file/d/1nmhpQLjuLsFO6ycAcM5q7MBKF90OGf2p/view?usp=sharing",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "UBM",
        "machine_category": "GERAL",
        "title": "standard UBM-16D speed capacity.docx",
        "url": "https://drive.google.com/file/d/1CBPdYes06LbEAcGLX8EJ2f1TzWfOY3m_/view",
        "notes": "Catálogo técnico do fornecedor UBM."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "GENIUS 8-16 PLUS Quotation for special gummy counting machine.docx",
        "url": "https://drive.google.com/file/d/1fpQkfjh76UulpX-xGgf5wlIl_blmyFcT/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "BG-400E Quotation Coating machine).pdf",
        "url": "https://drive.google.com/file/d/1LOZGGBLwS72Xr3bP0NQiafG_jWS9B_p3/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for Lawnmower.pdf",
        "url": "https://drive.google.com/file/d/1S91dhX4HRACo_sA75iPVn9oXsiFR07Qy/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "UBM",
        "machine_category": "GERAL",
        "title": "0123-UBM-180S fully servo model.pdf",
        "url": "https://drive.google.com/file/d/1XjFxq6DctKwK5A9GFmI8JBOIosBNTjN3/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor UBM."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SW-6L Full Automatic 6 Lines Powder Stick Packing Machine.pdf",
        "url": "https://drive.google.com/file/d/1PWgJdcVPunGGctB0lh76YBXWNooNdeVr/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotação.docx",
        "url": "https://drive.google.com/file/d/11CIQZz-NonIysmSVx7DXHOSY6R2Uexyv/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "PROJETO LINHA DE ENVASE SERVO MOTOR.docx",
        "url": "https://drive.google.com/file/d/1eDe_IW1vBLGUEDYkAbKOVq_2D6lcqi-b/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Multihead weighing bottle packing production line. quotation list. 220719.pdf",
        "url": "https://drive.google.com/file/d/1lKjkpjHn-S0T_5L3c-tAMwx4XY4VQlUe/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation list for film coating machine.pdf",
        "url": "https://drive.google.com/file/d/1d-AyaQQXRYkEEBMUEaih05dTF8m7mz4v/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo.docx",
        "url": "https://drive.google.com/file/d/1_A349ajJ2SM3U2N3yHQHW9U0NIbUpUv2/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotaçãodeduster.docx",
        "url": "https://drive.google.com/file/d/1TFYEOtnqRt6UpYNvWwgMWr3pfBXAsHLX/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Price list of BG Series automatic tablet coating machine.docx",
        "url": "https://drive.google.com/file/d/1-YcqMeAfozaDOnveapSc3xRNedadwZVy/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "UB-12 counting production line.pdf",
        "url": "https://drive.google.com/file/d/1ACSqPeC9De53iJe9sqHERPhZLQ8-CNOw/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SW-320C 4 Heads Weigher Gummy Packing Machine.pptx",
        "url": "https://drive.google.com/file/d/1BjKDuhSGT6Kd3oCAnLHdYu2Ib12ongUz/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "High Efficiency Film Coating Machine.pdf",
        "url": "https://drive.google.com/file/d/1gdPYJSc52qT3NUu4C6SUbNOoPZdYVpN5/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SJB-06 triangle bag inner bag and outer bag integrated machine.pdf",
        "url": "https://drive.google.com/file/d/12WzmrF-xqs5fSS47M9V_JHTD39-lztIq/view?usp=sharing",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "GD8-200B Rotary zipper bag packing machine for herb tea.pdf",
        "url": "https://drive.google.com/file/d/1aCnsOXyOpLSr54mOg7K0_wgJwsICNIbS/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "KL-420 Automatic Peanuts VFFS Packing Machine catalougues.pdf",
        "url": "https://drive.google.com/file/d/1T8a06Hg5F1RV_oEdhPgUg6W2U5TzeVCm/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "soft candy bottle packaging production line.pdf",
        "url": "https://drive.google.com/file/d/1R9HYaHdz-ggL-qEPZzsNCYweUKZ5j41s/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Automatic High speed tube bottle counting machine for effervescent tablet.pdf",
        "url": "https://drive.google.com/file/d/1Vq2_xKzM9wjGBd_gPm61cz8xyuVuNvhi/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZPP-40A effervescent tablet tube packing machine .pdf",
        "url": "https://drive.google.com/file/d/1i8LXoYH7NjXzDg7lY3JkP7LAGD7Za-m6/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºozp60.docx",
        "url": "https://drive.google.com/file/d/1RPUTiCPaNqd_gbKF3erpnCCh0HErAXkc/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZPP60 Effervescent Tablets Tube Packing Machine.pdf",
        "url": "https://drive.google.com/file/d/11StXYu_U3u_FaiaHLLMkZPEcymVywWCJ/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZJS-A Electronic Capsule Counter.pdf",
        "url": "https://drive.google.com/file/d/1PsOQTK5fa3sqBSxair1wDWuV-pilq_Oq/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YL series counting machine details.pdf",
        "url": "https://drive.google.com/file/d/17aW6bWYrVCALz0ZWShnA4UEfUuXbijoS/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotação LFP-150 High speed vertical capsule polishing machine.pdf",
        "url": "https://drive.google.com/file/d/1fXtTqs4tbcfRDHHA44PRoaoeJrZtUitx/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "JFP-110A Capsule polishing sorter machine.pdf",
        "url": "https://drive.google.com/file/d/1OFTRUWV2jKc6GVSLGmptUDX1dcjKKsux/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation for DXDC-21DX Pyramid tea bag packing machine with outer envelop 20190725.pdf",
        "url": "https://drive.google.com/file/d/143xQQju9O0WLk7nf-v4CpreGWdCxJzTX/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YL Series electronic tablet capsule counting and filling machine.pdf",
        "url": "https://drive.google.com/file/d/1DRL7Eb1A5ct-TfULYOCFsy6G2vTlPMdD/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YL-2(4) electronic tablet capsule counting and filling_machine opration manual.doc",
        "url": "https://drive.google.com/file/d/1ua4bw64zNxELeW1Sn5iIuzJwO7E0wNPF/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Grepack Quotation for HC-180SPX Doypack Form Fill Seal Pouch Packing Machine 202606 (1).pdf",
        "url": "https://drive.google.com/file/d/1Tv5MYLopxf_2a67dC2juWNGWFTmRLjM-/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "cotation.pdf",
        "url": "https://drive.google.com/file/d/1Ab_7xaEkP9pqfR7tt9gKnwFnfR-lkprO/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Preliminary Quote.pdf",
        "url": "https://drive.google.com/file/d/1NoPlH6tueNidRlWda6I_AgemqmbGTicV/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "INFO Packaging Machine-RL-DZ..docx",
        "url": "https://drive.google.com/file/d/1Uo1PjszNZiG7bbgd62iXfYbBRix3wMch/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Secondary Packaging Machine-RL-DZ.docx",
        "url": "https://drive.google.com/file/d/1c-Z73qrrWXEFZ2HtzJybRq71f2gmHDpq/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo BG2.docx",
        "url": "https://drive.google.com/file/d/1-igHvw61xSUBzYUGj6nYhD-shkU9hQz8/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "BG2 6 automatic cup filling sealing machine catalouges.pdf",
        "url": "https://drive.google.com/file/d/159Z2PJ5sifvRsixRWgWUM9PUIcuFqmaj/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation of HTC-2 Rotary Cup Filling Sealing Machine.pdf",
        "url": "https://drive.google.com/file/d/1zNWQ8qj47j2AvBMaFkaH-xML1y6vKhtl/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation of HTC-1 Rotary Cup Filling Sealing Machine.pdf",
        "url": "https://drive.google.com/file/d/1I7_MlQquESkyDd6XuRFshZAatZzS7YCO/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "1.0-8 heads gravity filling machine.pdf",
        "url": "https://drive.google.com/file/d/1G1pkprGFHTslnkbb0l1y6pg5SYMckSFj/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Oil Filling Machine Quotation Sheet.pdf",
        "url": "https://drive.google.com/file/d/1iiXK2GfXT0e8uLUZ9IQndqWyb9WVypeZ/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation for Semi-automatic bib box bag filling machine260512 (2).pdf",
        "url": "https://drive.google.com/file/d/1Bdu1LSGwwa9JGrasUQeenx7fXI5I2UUv/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "filling machine quotation (3).pdf",
        "url": "https://drive.google.com/file/d/1dOANkSM6Ta2OynvwAzolqA3DCS4M2oPk/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "APL-Automatic Bag Loading And Cartoning Machine (1).doc",
        "url": "https://drive.google.com/file/d/1lAkX3bGMyuxxK2H6pg5uHOrERIEgftiC/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation-Syrup Filling Line & Cartoning machines-V0402.doc",
        "url": "https://drive.google.com/file/d/11NWUC_kyJpg1j25SxFWWfHW814WOrgvS/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation-Automatic Shrink Wrapping Machine .doc",
        "url": "https://drive.google.com/file/d/1xXkVcAZPJ2Ig40zLPR1mBelVBvrpz9As/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "MIC-LL60 Auto Dropper Bottle Filling Capping Labeling and Cartoning Machine 26-03-20 (1).pdf",
        "url": "https://drive.google.com/file/d/1vWG_bTCJaCv-8vz7wvyaqr3dI5Snd8_F/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Rotation table for Syrup filling capping labeling machine.pdf",
        "url": "https://drive.google.com/file/d/1F8NHOvvNJX_3uA665mrJvtbIVxwsQey1/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "QUOTATION-BZH-50 Automatic cartoning machine.doc",
        "url": "https://drive.google.com/file/d/11--N7_isvxXgcyhQMI5Z1j6cqciCgm2_/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "QUOTATION-BZH-120 Automatic cartoning machine.doc",
        "url": "https://drive.google.com/file/d/1y39cAmqLpPIyZwhMq8XRxwkhQhi0W1qL/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "4000CPH@350ml Canned Protein-Enriched Carbonated Beverage Filling Machine.pdf",
        "url": "https://drive.google.com/file/d/1zeafFhhJqVp-9Jazbqz1GPNjwGKfzrNC/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation_Gilson Donato (1).pdf",
        "url": "https://drive.google.com/file/d/1AV257W4a0KSYGyHg1ssEnvB_QVqqS-O8/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "IVEN Essential oil filling line Quotationl-Sarah-WeChat3.pdf",
        "url": "https://drive.google.com/file/d/1gUJ1KvFYlTkgmN3czCCmNKhdNMhmRHjj/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "AUTOMATIC PET BOTTLE MINERAL WATER FIILING MACHINE.pdf",
        "url": "https://drive.google.com/file/d/10kvzjLcNPxhH-qnMXz4NLEUGB_JUth4V/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Automatic round bottle sticker Labeling machine.pdf",
        "url": "https://drive.google.com/file/d/1ziWOo58ZGC2B9l6Jetd4oh6Xvs6FqH-X/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation of 4 head-liquid filling capping details.docx",
        "url": "https://drive.google.com/file/d/1MBLYxpJASdQ82yq1pUklXLJqVb3v6ZsN/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation of Essential oil bottle filling packing line.pdf",
        "url": "https://drive.google.com/file/d/1vEgCbomEmqClw8tHmwizhVFEm4FGr_Lg/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YETO -2)-Quotation of Perfume making and packing machines-25.11.9(1).docx",
        "url": "https://drive.google.com/file/d/1i4v5wTLyXfndqXsOQ1HP-wyzp0PsOjLv/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "16000BPH500ML PET Bottle mineral water filling machine line.pdf",
        "url": "https://drive.google.com/file/d/1ymjNOESEIdIQCNsyIt0IDE9sTgcx28bb/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "NJP4000D Quotation Sheet.doc",
        "url": "https://drive.google.com/file/d/1km2XL-q7TjEZAm4Pm33sWWLWpqY3Bqp5/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Union Liquid-Quotation of JTJ-A Hard capsule liquid filling.pdf",
        "url": "https://drive.google.com/file/d/1dMQhpgcHEFZIEs-7baK0xPtqu_wDuddM/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2023Dec-Quotation of 12 servo pump filling line.pdf",
        "url": "https://drive.google.com/file/d/1oA_qkQJ-vdNOPgymApryu-ZOHLvHRIRJ/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Nov28-Quotation of 4 peristaltic pump filling double head capping.docx",
        "url": "https://drive.google.com/file/d/1DV-FgciqyY5nJkB1RmsBncUqXiMCrOWh/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "priceGGS118.docx",
        "url": "https://drive.google.com/file/d/1snfnps65-bvsB5BUpoy1bYU_HzhdR6D-/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Glass Ampoule Filling And Sealing Machine.pdf",
        "url": "https://drive.google.com/file/d/1dIYqAdXIjt4JfiuczC498swJva-xOoBh/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Filling line--HZPK--2022.3.19.xls",
        "url": "https://drive.google.com/file/d/1nhqpJWmN4Bpq6psa9ZhzoAq28Jncss-5/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "QGQ750 Automatic Aerosol Filling production line quotation list-210323.doc",
        "url": "https://drive.google.com/file/d/1dz-CxfWx6KeBZeG2Qq-z4gKaFRxzhhTg/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo SG-1D.docx",
        "url": "https://drive.google.com/file/d/1TT4yOJ2di_Mx6O7pOr5_FDeurtovJJjm/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SG-1D Liquid bottle filling and sealing machine.pdf",
        "url": "https://drive.google.com/file/d/1Ubp8SsDsnrA44PR-lZi5spPttMdtCe4R/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "NJP-2500C(new).pdf",
        "url": "https://drive.google.com/file/d/14kxeQNGPRESMD8y1xh2BURARmQER-kix/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "LZH-120D and ZH120D automatic sachet cartoning machine catalogue.pdf",
        "url": "https://drive.google.com/file/d/1SP70x0SsbR58xLNi06jxYAsRLXWE2ohx/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo.docx",
        "url": "https://drive.google.com/file/d/1yK1-yGTaG5jJZQIIcuJ4b5ariY4iLzWs/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "WZH-130 Automatic cartonning machine and pillow bag packing machine catalogue.pdf",
        "url": "https://drive.google.com/file/d/14tWlxolBNbrLQQqOB5Q6f-wfNi9Q4bQF/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DZH-120 mask box packing machine.pdf",
        "url": "https://drive.google.com/file/d/19KQ67Kb0VsUaGvQ8d6G6zbXe4X91uoD8/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "JTJ-A Pro model.doc",
        "url": "https://drive.google.com/file/d/1cVttqTVXs5LEykEFudIzkA2rAyS5ZCv3/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "NJYF300C liquid capsule filling and sealing production line_catalogue.pdf",
        "url": "https://drive.google.com/file/d/1zR1UUlM6MBU8fKUfaptsx4LBqngPzRwo/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZH-50 multifunctional semi auto vertical cartoning_machine.pdf",
        "url": "https://drive.google.com/file/d/1FzuxgjdNCApwfMPyYITn8JjjRtW1SN_x/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZH120P Automatic cartoning machine for bottles.pdf",
        "url": "https://drive.google.com/file/d/1H9uwgB2aT_gF-RdywB3wLJFSR9AGt-uS/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Price list for NJP series automatic capsule filling machine.19814.pdf",
        "url": "https://drive.google.com/file/d/1OxaD7SPj0gv_RBj_IFd-HWqfU-OJCNY2/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "LZH120P Automatic vertical type cartoning machine for bottles.pdf",
        "url": "https://drive.google.com/file/d/1Pyd-mLxE1lsMu191IaO9kJGlcwQhn2LZ/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZH120 Automatic cartoning machine for blisters board.pdf",
        "url": "https://drive.google.com/file/d/1DS-g47dq-NvScr2qPkXLtK9-SPVhuzFV/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "GGS118´╝ê240´╝ëPlastic ampoule liquid packing machine. complete version.pdf",
        "url": "https://drive.google.com/file/d/1OjFyxLL8J5s3RptgAFh6H2iesYKzKHXV/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "AOLGE",
        "machine_category": "GERAL",
        "title": "Aolge AG-600X heat shrink packing machine.pptx",
        "url": "https://drive.google.com/file/d/1B_jqT1Fw8YOXh2kpXH5hnEYaIE9CFpE2/view",
        "notes": "Catálogo técnico do fornecedor AOLGE."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "600X heating shrink packing machine.png",
        "url": "https://drive.google.com/file/d/1PJ_h8jWr4dphkMI_fhIl9GSYiHw44sP9/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Box motion top-feed film pillow packing machine.png",
        "url": "https://drive.google.com/file/d/151gsbyQexSDLgR_Y5K6-BUeHDTwMsUVT/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "rotary cutter flow shrink wrapper.docx",
        "url": "https://drive.google.com/file/d/1kVgUpqOz8cN_m7O3O454tMOLGOnFxF_I/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "AOLGE",
        "machine_category": "GERAL",
        "title": "Aolge Quotation of 600X Pillow heat shrink packing machine.docx",
        "url": "https://drive.google.com/file/d/1saz5vKtxR9ePHd_LXcuDGkMG4o281q-h/view",
        "notes": "Cotação comercial do fornecedor AOLGE."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "LSU350 Auto sorting counting & flow pack machine.pdf",
        "url": "https://drive.google.com/file/d/1kmA0aI_-1CpyirgAYC9l__MuIlGeOobV/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "TEFUDE quotation´╝ê20260622´╝ë.pdf",
        "url": "https://drive.google.com/file/d/1X5KgqL8iONxLyLzEXOxE8QQIWnRH5ZRZ/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "100kg Pet Treat Cold Extrusion Machine with Single Head Cutting.pdf",
        "url": "https://drive.google.com/file/d/1DKmbQYX01Tx31Dx4A0iOqqj5Lc34qU7x/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation for Customize ZX300 Counting +Flow packing line.pdf",
        "url": "https://drive.google.com/file/d/1LLtle1T29GYSkRY56knvzPUaj8TYT3kg/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "quotation of snus production line.pdf",
        "url": "https://drive.google.com/file/d/1tvrdmWEZ55LJtBfIJJ0wMxt74SJHvyjK/view?usp=sharing",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "AFPP300Y-2.pdf",
        "url": "https://drive.google.com/file/d/1zMTPDEq6Htg0a6XEC225aJrCYrX6dxQG/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation+of+Fully+Automatic+Rigid+Tube+Filli.docx",
        "url": "https://drive.google.com/file/d/1ktfZiN53iQZJ1wEwj6cNhMvAgFpv32gQ/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ZJW300 Full Automatic Cartridge Filling Line ---20260605.pdf",
        "url": "https://drive.google.com/file/d/1nUpKe4t-L0f85hAqRlWYpg2Jwg3ON11Z/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation Pharma of CLM300 Vitamin pectin gummy production line.pdf",
        "url": "https://drive.google.com/file/d/1if3yXO2jHfV40oE9N7YuQMYqgMYO_bvH/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "16 lane vision counting bottling line to Jose 20260522.pdf",
        "url": "https://drive.google.com/file/d/14E3DPmBQmTy2Z3nStAI0q4MsTsSadU4H/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Modified PI For SCL-600 Fast loading metal mold gummy production line. RYPM260428.doc",
        "url": "https://drive.google.com/file/d/17SIIzM6VNbkDCgMJZNQCNljdMXsEqTTX/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "PI For SCL-300Model Fast loading metal mold gummy production line. RYPM260428.doc",
        "url": "https://drive.google.com/file/d/1GyfW-pBf_WuoWUDENWg_jCMwj_l4TUpG/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "100Aþöƒõ║ºþ║┐Õ╣│ÚØóÕ©âÕ▒ÇÕø¥.pdf",
        "url": "https://drive.google.com/file/d/1r5ookS-PksE4ASA1m6tGs2iU5-TBl_4O/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "UBM",
        "machine_category": "GERAL",
        "title": "Apr1st-UBM150 Gum candy making machine.pdf",
        "url": "https://drive.google.com/file/d/1nagLw1fqOWLdPV7c54reTLfIGCwOWRLV/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor UBM."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Rich packing&#39;s quotation of 16 lane vision counting bottling line to Jose 20260522.pdf",
        "url": "https://drive.google.com/file/d/1Es-cuD7PzAY2o66zwWWDmMa5xAgqp_vn/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Tecfag Plastic Bag 6003VDB Q726051803.pdf",
        "url": "https://drive.google.com/file/d/1_ik_Zhvpa3I1-9Wpp3vmEvovPiin-giB/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Proforma invoice (Õ¢óÕ╝ÅÕÅæþÑ¿´╝ë (2).pdf",
        "url": "https://drive.google.com/file/d/13N3nBrvukmk9VM2OI2IOrOCAQsr_nZT_/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "tablet capsule paking line20260317.pdf",
        "url": "https://drive.google.com/file/d/17D8yNlZEEs-xCkV9m7qC21kYRWILQHLB/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Þ¢»þ│ûþ¢ÉÞúàµò┤õ¢ôÞºúÕå│µû╣µíê20260309 40-50 bottlemin.pdf",
        "url": "https://drive.google.com/file/d/1ORpDg-LKbGNAwXpzmOTXw2WM2boh3jKN/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SED-T16SP Gummy Counting Machine.pdf",
        "url": "https://drive.google.com/file/d/1uaz7MN1-hywRMp9AdLjHJinqN0B4cNUF/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SED-10DTC-H 10 Heads Weigher and bottle filling Line.pdf",
        "url": "https://drive.google.com/file/d/1HB-nmn8u5ZplnI4vGMOE-kkaHEvgibkz/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation for packaging line.pdf",
        "url": "https://drive.google.com/file/d/1IbJ_wToK4HzeIAP-peQGGIMIQ0MbP8kt/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "EGHF-01 Single nozzle hot filling machine  from Eugeng.pdf",
        "url": "https://drive.google.com/file/d/1QWdMNJgDvRxBNiaCvfxtsCHc0G8n6-os/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Þ¢»þ│ûþ¢ÉÞúàµò┤õ¢ôÞºúÕå│µû╣µíê20260227 88 Õ»╣ÕñûµèÑõ╗À-Þï▒µûç(1).pdf",
        "url": "https://drive.google.com/file/d/1p-bxixmp3AwfZa8aj7rL1fFw0iNTXdVN/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Õê®Õ║Àµ£║µó░þôÂÞúàþ║┐_1_18_translate_20260228135745.pdf",
        "url": "https://drive.google.com/file/d/1xIry0mLYltZwsycv7-lVd__xfyi8EsOM/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "1_Õê®Õ║Àµ£║µó░þôÂÞúàþ║┐_1_18_translate_20260228135745.pdf",
        "url": "https://drive.google.com/file/d/1Yaq0EQO4K4e9qpKOMvsA7-aA6N6yX1qh/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Gummy bottle line Quote.pdf",
        "url": "https://drive.google.com/file/d/1XTFMUZG4LuZK4-9DhWq5PXSWwuGY2no0/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Þ¢»þ│ûþ¢ÉÞúàµò┤õ¢ôÞºúÕå│µû╣µíê20260227 Õ»╣ÕñûµèÑõ╗À-Þï▒µûç.pdf",
        "url": "https://drive.google.com/file/d/1JxNUoGYvoHkoiEjL6CBSfEl9rjy3ZnUh/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "The Specifications of Fully Automatic Powder Cans Filling Seaming Packing Line (PSH-L)  300g 1000g.pdf",
        "url": "https://drive.google.com/file/d/1DOWyHN1gORD2pyawtYxJaRGtIRVelTbe/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Automatic Gummy Weighing Bottles Packing Line equipments list and quotation. 260227. tecfag.pdf",
        "url": "https://drive.google.com/file/d/1NqYCM_LvpJoAjETkAxHBKco1-KVHM2xd/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YIFEI Cans Filling Capping Machine Quotation Doris µùïÞ¢¼Õ╝ÅµÄÑµûÖ25-35þôÂ.pdf",
        "url": "https://drive.google.com/file/d/1HYJoWyOZAit3ypKh-W_Dh9iAG2_Xc2AD/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "EGMF-01A Automatic nail polish filling machine from Shanghai Eugeng.pdf",
        "url": "https://drive.google.com/file/d/1ePXWFPnb1IFwlsQyXcyVI9U9B7d8wWUz/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation-Tecfag.pdf",
        "url": "https://drive.google.com/file/d/1q1g8Xtr-SxnY06pAlY2RZXfY-HinOLH9/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation - Disposable tableware packaging machine From Alice Yang 0226.pdf",
        "url": "https://drive.google.com/file/d/17zWojtn5xKzz5VAUdxeDYVaH93jvFG8y/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "CANDY",
        "machine_category": "GERAL",
        "title": "CLM300A Gummy candy production line.pdf",
        "url": "https://drive.google.com/file/d/1IOGqy0xdLnkmXXe03ytj7whoBGh4DG6L/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor CANDY."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Modified PI For SCL-300 600 Fast loading metal mold gummy.pdf",
        "url": "https://drive.google.com/file/d/1CptIJIrzNA14k_s5sgHLbjvHcexL3_Qt/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "PI For SCL-600 Fast loading metal mold gummy production line. RYPM260128.pdf",
        "url": "https://drive.google.com/file/d/1y0_xR8ekHXR4VH6W_1o9WbJyZQ2bo_sd/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "5g Gummy making production line project. quotation list. Date25.12.19.pdf",
        "url": "https://drive.google.com/file/d/1o_sSkls4xtwOiLXgiFiQltRqfeICchY9/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "HLGZJ-50  Fully Automatic Cream Filling, Pressing and Capping Machine-BRTC.docx",
        "url": "https://drive.google.com/file/d/1q8OmJutDT1oS3plOzl9WzEKxSCkYfEkr/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Granule Filling Machine (Four Scales)-BRTC.doc",
        "url": "https://drive.google.com/file/d/1sfocrNGeCiyUMyA-QdeJNdbHK1pS7vcX/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "´╝║´╝░´╝¬´╝ì´╝ö Intelligent Four-function Tablet Tester catalogue.pdf",
        "url": "https://drive.google.com/file/d/1gka9WkEgaSx9pU2hHf91xQjbU2tvFzx1/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YD-35 Intelligent tablet hardness tester cataluge.pdf",
        "url": "https://drive.google.com/file/d/1IXgFLVppJyQIjmE7lafsB1JSsSfyvKS-/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "CANDY",
        "machine_category": "GERAL",
        "title": "Small lab type pectin and gelatin candy making machine catalouge and quotation list.pdf",
        "url": "https://drive.google.com/file/d/13m54bGUsonC15Hs1t36dixFjmdVolljq/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor CANDY."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SCL-300 Automatic sugar making production line . new quotation list.231103 (1).docx",
        "url": "https://drive.google.com/file/d/1dlKJQTKxEUPUBc1L1HrunS2IshteDMIu/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "CANDY",
        "machine_category": "GERAL",
        "title": "SCL-300 Model Automatic jelly candy depositing production line.Quotation list.231017.doc",
        "url": "https://drive.google.com/file/d/1rPrpAOnX93EV8NLoEJaEIh1NJhQd2dLl/view",
        "notes": "Cotação comercial do fornecedor CANDY."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Powder filling line--HZPK--2022.12.9.xls",
        "url": "https://drive.google.com/file/d/111B1IOsSyhEzDbG65j9wuFqQ_5g-CaDc/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "(C)þ▓ëµ£½þöƒõ║ºþ║┐þñ║µäÅÕø¥2022.11.30.pdf",
        "url": "https://drive.google.com/file/d/1G0bxE01tWGiN506_vUNkZpc5wHgoCeRX/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "1130-Powder filling capping production line.docx",
        "url": "https://drive.google.com/file/d/1It4LSxKakYcMKOppPkjeYUdjrqAt2XTl/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2022Nov-Powder filling capping production line1.docx",
        "url": "https://drive.google.com/file/d/1LvaSyO0o0Z0L0SpcbtvkMijVv_zkURvP/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2022Sep-powder production line.docx",
        "url": "https://drive.google.com/file/d/1GS9WDRMxWbU_WKReBWTt0hpq9eh7rIXS/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Filling line--HZPK--2021.11.1.xls",
        "url": "https://drive.google.com/file/d/18W2Je6XnBAI4W4SOnpHf_jnF0CHW5t3Q/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "CANDY",
        "machine_category": "GERAL",
        "title": "SGDQ80 Automatic jelly candy making production line catalouge.new.pdf",
        "url": "https://drive.google.com/file/d/1-GGEqejFhwjTQi2EZPwCTY5UJZLQ-FwG/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor CANDY."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Filling line--HZPK--2020.9.26.xls",
        "url": "https://drive.google.com/file/d/1KtxBT3eILLYXvqc380Qa5-2fC3-obRtE/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "NF-80_120_Automatic tube filling and sealing machine with CE certificate.pdf",
        "url": "https://drive.google.com/file/d/1Eybg_mgz0k3AnNlTUEYVSZo-rfPjWkkR/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SGDQ150 model gum line. Update quotation. 20922.doc",
        "url": "https://drive.google.com/file/d/1eYM0NsxRmEGHxFcu_c5Ws8dj_2tHtSX2/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "CANDY",
        "machine_category": "GERAL",
        "title": "SGDQ150´╝êone row) jelly candy depositing line (SERVO MOTOR DRIVE).doc",
        "url": "https://drive.google.com/file/d/1G7gv-Ygiqq094P-5v4BaYEoAe9cN4Y0R/view",
        "notes": "Catálogo técnico do fornecedor CANDY."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "NF60 model automatic tube filling and sealing machine.pdf",
        "url": "https://drive.google.com/file/d/1DkJS7qNEWgZJrtEQg8TYpI8LlUpiDFfD/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Ú½ÿÕÄï0.5-1-2-60Þ»┤µÿÄõ╣ª(1)(2).doc",
        "url": "https://drive.google.com/file/d/1gQ7ZVWE9nO6EiH5gp79DgSA0gERa6WoM/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Robot Information-Tecfag.docx",
        "url": "https://drive.google.com/file/d/1ICJJvYORzxpI_2Dg9-r-5BqzMNBtmH41/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Oil Spray machine - Jane Zhang -2026.05.21´╝êÞøïþ│òÕûÀµ▓╣µ£║´╝ëÚô¥µØí.pdf",
        "url": "https://drive.google.com/file/d/1DQcx00XyZmkp6Ai1oSvGL51C1vJkqj6q/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cópia de Equipment quotation list for plastic bag stacking^J bundling and palletizing project - 20260620.xls",
        "url": "https://drive.google.com/file/d/171T-Lkt21BaOCdYz9D6d2FUZXosmDo0q/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "quotation for irregular lollipop from YY.pdf",
        "url": "https://drive.google.com/file/d/1YgRx5ARJqr3qlI5P3_nghHxQnTqsVeMY/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Offer-RE26052905U-250L Chocolate Melting Tank, Lobe Pump from Rayen.pdf",
        "url": "https://drive.google.com/file/d/1Njk91HKacFf2MbMmL8-6S29KC076xdKh/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Mixer + bomba de transferencia.docx",
        "url": "https://drive.google.com/file/d/1dvk5MQxJmhyR808pTsGV8wc4I8CSmHSB/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for SS304 250L Heated Tank and Pump and Filter.pdf",
        "url": "https://drive.google.com/file/d/13aQBFt4JudwKIMwSRFsA04i5lIXN3FBY/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "1.Henger Quotation Of Foam Cleaning station.pdf",
        "url": "https://drive.google.com/file/d/1hFIWsufuPq7shlFnBQohuHZiWl9MQtpB/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "VPD250 INOVANCE 20260527.pdf",
        "url": "https://drive.google.com/file/d/1sik7TSj4NnU2l700za7YPmo1GwRWr7-R/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YINDA YDLH-500 Ribbon Mixer Quotation Sheet 20260506.pdf",
        "url": "https://drive.google.com/file/d/1mWuHPaQGJ99ObaIgnKgbWm7RcEADetzf/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "JH1810 Pizza line quotation-360.docx",
        "url": "https://drive.google.com/file/d/1nGnCPNEsun5-Rx9b8Oq8EmfpMp6QFt1e/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation Offer 1000liter Milk Homogenizer Tank-from Bidragon Machinery-Molly20260319.pdf",
        "url": "https://drive.google.com/file/d/1k1I7qAKYpQOBuyoWl2UbMKH4ETgP4rLu/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "500L Double Ribbon Blender.pdf",
        "url": "https://drive.google.com/file/d/13BPwVbnPtIuezXYy1FzVzR9AQcsMdpaA/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "300L Double Ribbon Blender Drawing.pdf",
        "url": "https://drive.google.com/file/d/1vadBWe-EaeC11EAoPX8hfoaeZnmQz3F5/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation of  Screw Conveyor and Single Shaft Paddle Blender1.pdf",
        "url": "https://drive.google.com/file/d/1hfb0DM0lG8zbAsrT-tnPmTriTS9l42Oe/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Single Shaft Paddle Blender (2).pdf",
        "url": "https://drive.google.com/file/d/1OJUajxtkB9UXbiS6pp6KXJP6VsW8naut/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "4. 40L Lab Mixer-update.pdf",
        "url": "https://drive.google.com/file/d/18OU0tZr3joP5Gek6yWH_61_VHzzv9lFF/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2. Quotation of 40L Lab Ribbon Blender and 100L Standard Ribbon Blender.pdf",
        "url": "https://drive.google.com/file/d/1qRIq7MemFPqku6YQv_LjCOJ9P5ENqAUG/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Single Shaft Paddle Blender (1).pdf",
        "url": "https://drive.google.com/file/d/1ZFatWEF9eNsMSTS89BoL98LF639SviUQ/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "(Yupack)YPK-4025 fully automatic high speed carton erector.pdf",
        "url": "https://drive.google.com/file/d/1uexQJwyG_0BzxSo1zHTM-9QXt_Kxiatr/view?usp=sharing",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "the oil heating jacket and heater + detalhamento.docx",
        "url": "https://drive.google.com/file/d/1uOCU3c7dNDAzWX0dQsqeHL0DSI7in5mW/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "260207 MOSUN MSZDGS500 EXW QUOTATION-Gilson Jose Donato.pdf",
        "url": "https://drive.google.com/file/d/1pLoFFKxyJbcM08NToEJfP_-sDZ_8wqbt/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "MSZDGS500 Automatic Shoe Carton Box Making Machine.pdf",
        "url": "https://drive.google.com/file/d/1Cgs5sRzFvZhPvwf8Qp0aRLeuuUeDfIlG/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotation Chocolate sauce mixer.pdf",
        "url": "https://drive.google.com/file/d/1XNoqV0DCDFApfSWJQAoZNwE8lxIv6fBx/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "3000L Double Ribbon Blender.pdf",
        "url": "https://drive.google.com/file/d/1lXg8KDd-fn1JuP-760Qf_1fqKj-Oj4nP/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Tecfag Brazil 3000L Ribbon bender Proposal Quotation 20260115(2).pdf",
        "url": "https://drive.google.com/file/d/1rtW6uOjp9Jcea4Co3aGwtmrj3HdOx7Uo/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YDLH3000 Ribbon blender Layout Drawing 20260115.pdf",
        "url": "https://drive.google.com/file/d/1CitcDe1huEkP7YF-mbB5QWdse-ye4ou1/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "1500L Ribbon bender Proposal Quotation 20260125.pdf",
        "url": "https://drive.google.com/file/d/1qlLL_acTgdNlXG9EtqV-uv6VNbW38dvB/view?usp=sharing",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Chinese stardard 1500L Ribbon bender Proposal Quotation 20260127.pdf",
        "url": "https://drive.google.com/file/d/1s9a3snjMPJ4LhTyo5GBEacoKXI_xjUXy/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Guangzhou Sipuxin Product Catalogue.pdf",
        "url": "https://drive.google.com/file/d/1NbOsK10eXAoLcnppN4GDcCKYogVZ9i7h/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Catalog-Sokos&Newpeak µû░Úø¬Õ│░þö╗Õåî.pdf",
        "url": "https://drive.google.com/file/d/11c0lhYOm5bTqWWFDA6a4mTubvJsKqgG7/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation-20260202-OPP labeling machine-SOKOS.pdf",
        "url": "https://drive.google.com/file/d/1AJLuAUBH8zAW3kkgoWuGE_qVuS0c3kAS/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Osmose Reversa TECFAG03T.docx",
        "url": "https://drive.google.com/file/d/1C9C7iihjm7mK4t2f8FfflhqiJ2nROExi/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "0.25Ten-GB.docx",
        "url": "https://drive.google.com/file/d/1Es_ZjDmo0neQttRjtb7RhwZrXLMTK4Sr/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Automatic cups packing machine line with custom services for BRTC.docx",
        "url": "https://drive.google.com/file/d/1SFXU-N7QKEhgFAfvTa7vJM1RUiyZdDOp/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "U02B2508-Quotation of ribbon mixers.docx",
        "url": "https://drive.google.com/file/d/1KtS8rUw58YkKxOToZcUpNzUujmHCGE_y/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation of HTFD900L-75..docx",
        "url": "https://drive.google.com/file/d/1__YHp1kJKUkZad_oAkLhwhh_mHsC5qzU/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2024Õ╣┤µû░þëê(ÕÄ╗).pdf",
        "url": "https://drive.google.com/file/d/1jYnHO-dA2QjeQyo9O2ikGr2KqffdWDa-/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo.docx",
        "url": "https://drive.google.com/file/d/1r7pgSJEiQCfoy-0BAPe6tbSO5FbDEWWi/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "V mixer quotation.pdf",
        "url": "https://drive.google.com/file/d/1-jlzT-AJMcSq3iAcxOfx2hyoQoeWDpHl/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Mar20th-Quotation sheet.docx",
        "url": "https://drive.google.com/file/d/13HJEvs0Ecgal69jnRPksZTLPHD4K9mJs/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo Oral dissolving.docx",
        "url": "https://drive.google.com/file/d/1jC60Na4uj1S6d4GqokVxPzadXhFMeywt/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Oral Dissolving Film prodction line catalogue.pdf",
        "url": "https://drive.google.com/file/d/1-7PFwkFXyJX3eglHlo2uzNBqa5MSYUjq/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo YK.docx",
        "url": "https://drive.google.com/file/d/15WtEyp63wWkW5pv8vZv0fivXR4Dh9hKK/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotação.docx",
        "url": "https://drive.google.com/file/d/1wlrVPK-g3r_34vTX45ngJ5FvyXrWiwk_/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Small type sugar making machine catalogue.pdf",
        "url": "https://drive.google.com/file/d/1xssufeuCFtTmH-24hQqSrW8u7gth3hh7/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "WCSJ-10(20)(20B) Universal coarse crusher.pdf",
        "url": "https://drive.google.com/file/d/1D-qoBa6itYnXzLWI3_zHzZlAZGYvmCG9/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YPT Non woven bed sheet cover machine catalouge.pdf",
        "url": "https://drive.google.com/file/d/1UpslxU7OVomhSFMwv8lAGpsFFwkhzRWT/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "V Series high efficiency mixer.pdf",
        "url": "https://drive.google.com/file/d/1_fiTB1j9yZKNmzpwMP_EN8PELfVVlIC3/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "YK Series oscillating Granulator.pdf",
        "url": "https://drive.google.com/file/d/1-VDu9BTt4WmpB2zZQ2fEXbQuVn3hxEju/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "GHL-10 High speed mixing granulator.pdf",
        "url": "https://drive.google.com/file/d/1SSsOdID6A_BYgxtsoVuQYGnwDzyXeAQ1/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "FLG300 closed type granuatlion line for tablet capsule machine.pdf",
        "url": "https://drive.google.com/file/d/191Ed2hWo8ji56OVSiaWcXJwTg3VpYnz2/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SBH Series 3D Motion mixer.pdf",
        "url": "https://drive.google.com/file/d/1bjcMhO3pR3wXmsYxwAmAQhptXiTtAsgJ/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "ESCOPO DO PROJETO - SELADORA EM L COM ALIMENTA├ç├âO AUTOAMTICA 2X3.docx",
        "url": "https://drive.google.com/file/d/112RVFRawiBI_s_vJs3M-rZ7SKm0W0lez/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Informacao detalhada.docx",
        "url": "https://drive.google.com/file/d/1qj78005WLk9qLxRL59IbAX0xxHmIzzTp/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote LY115060501 PRO-625.pdf",
        "url": "https://drive.google.com/file/d/19k-8XEPvN-qbYzn-4x5LWoU0M38pgp8w/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for  JL-250III servo softgel production line with smart dryer-260526.pdf",
        "url": "https://drive.google.com/file/d/1yVNhIh1OkYxik76put2BGre2lddqToUB/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "JL250III softgel production line layout-260526 dehumidifer tumbler dryer Model (1).pdf",
        "url": "https://drive.google.com/file/d/1MsJmvpJvRwGHqAUeZAARx2WaUJJSlWPe/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for  JL-250III servo softgel production line with smart dryer-251030.pdf",
        "url": "https://drive.google.com/file/d/1HYNNiiPsIAR79mO0wVmWaJLm-XIKrURM/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Lab Suppository Production Line ZL-1L(B)- 2026.05.20.pdf",
        "url": "https://drive.google.com/file/d/1qtt4RoAzHnyy9Pr6iFwE1b8TjlIMFvzq/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Automatc Round Jar Labeling Machine .doc",
        "url": "https://drive.google.com/file/d/1NjQNlx-afXHChggv-G9PdmiapWp2x2Re/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quotation-Syrup Filling Line & Cartoning machines-V0402.doc",
        "url": "https://drive.google.com/file/d/1REa9Um6px_S_54NRerLYa59cq7uj57kp/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Separador de disco.pdf",
        "url": "https://drive.google.com/file/d/1Qfhn8QjKDwKc065kpv1bsWMaUfr092O4/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Rotary type pre-made bag packaging machine µùïÞ¢¼Õ╝Åþ╗ÖÞóïµ£║.pdf",
        "url": "https://drive.google.com/file/d/1BLlBcNgX6zDNvhZwWx8I3UzcNp3axiqz/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Envasadora de agua 12000bottle per hour  USA.doc",
        "url": "https://drive.google.com/file/d/1BhLn2FFw6ebTL5Wy76Lbl6escb5_R_RO/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Tray for HVT.docx",
        "url": "https://drive.google.com/file/d/1ClyOkD9LfzLX2FgI_i4eSMvYZLe9nICK/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "SHIN",
        "machine_category": "GERAL",
        "title": "20250916-J1-304 Quotation of HVT-650A Automatic Tray Gas-flushing pack Machine Double Station-BRTC.docx",
        "url": "https://drive.google.com/file/d/1DLQx-NWF1xnLDqAKWGoEHhIDxGjRrpwq/view",
        "notes": "Cotação comercial do fornecedor SHIN."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Qutation list for suppository-25.08.05(1).docx",
        "url": "https://drive.google.com/file/d/1rzn5E7N4OFi3L7kEuIEUzYMHGk8-hOn4/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "0203-SJ3LS Automatic Suppository Line.docx",
        "url": "https://drive.google.com/file/d/1O7hgcuBpQPhvs_KBECZAuie7MIToWkPY/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Rotuladora de ampolas Y-500 Labeling machine proposal.doc",
        "url": "https://drive.google.com/file/d/1eyy3imrsegV6sqzJSIpDzIm3LJFyIROW/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Modelos de comprimidos.pdf",
        "url": "https://drive.google.com/file/d/1bNbl1wtFyhOgdC9Ihs4MDmbjSmnk0ZmO/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "HVT-450R Rotary type quotation and trays bandeja.docx",
        "url": "https://drive.google.com/file/d/1c1IjIq74OhguVbscRHj7POly7ucC2c3H/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "bandejas retas PE.doc",
        "url": "https://drive.google.com/file/d/1SFLTvzEmgeBdHwwaoPA8-YexyhFx2CfT/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "HVC-760FS Skin packaging vacuum sealer-e BANDEJAS.doc",
        "url": "https://drive.google.com/file/d/1jFL994ioOQZK1riNoATqxlnMFMkOXkG2/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPH-260H automatic high-speed blister packaging machine catalogue.pdf",
        "url": "https://drive.google.com/file/d/1z-uYao5bZu0CzGdy_KlXD6HmoiF_0ENY/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Softech 250III - Servo Motor.pdf",
        "url": "https://drive.google.com/file/d/1LqpG96XU8k8XnFZhC7ZH8wpefmOYmTSU/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for double deck intelligent tumble dryer 24 dryers-240506.pdf",
        "url": "https://drive.google.com/file/d/1DtG_6UgEpOVjeN2vA84AzxAPd5F0hLy_/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "JL150III softgel production line layout with dehumidifer tumbler dryer-240915 Model (1).pdf",
        "url": "https://drive.google.com/file/d/1TkcKgJWxidBLKGGFOvP_0J_Ad_qOvjY_/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for  JL-250III servo softgel production line-240404 Version 2 (003).pdf",
        "url": "https://drive.google.com/file/d/1OVgQvUJE3B0XAh_FwZrXk3Mojo0J9SAP/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for  JL-250III servo softgel production line-240628.pdf",
        "url": "https://drive.google.com/file/d/1FRv56DIaa19KrnAau5WM5mnQVJY1koOn/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "melting tank mixer electrical panel 2024.8.5 .pdf",
        "url": "https://drive.google.com/file/d/1Nya-RH6YNdyd2bB_So5d4Xa3ddaD2NOq/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "JL-150III  Softgel Production Line Quote  with smart tumbler dryer 24-2.doc",
        "url": "https://drive.google.com/file/d/1tB5Fa2gI-5TiMf0jlsrbY-n0vZl3V1KV/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for  JL-300III servo softgel production line-240625 Version 1.pdf",
        "url": "https://drive.google.com/file/d/1uJmq8EcyZ2gBxGSrBeNFzXdmtM1O0y56/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for  JL-300III servo softgel production line-2400903 Version 1(1).pdf",
        "url": "https://drive.google.com/file/d/1umUcYhJF7Y2fOL2gphRc4BcdUeR8UECj/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Softech - 250 Plus com Servo Motor + Sistema de Secagem Linear Duplo -_db0dc985-3ded-4db5-a3e7-9d9bc70c76f1.pdf",
        "url": "https://drive.google.com/file/d/1N8ZqF7yUC_oT0fS6EeTHYmuIfbmnPuwf/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "JL250III softgel production line layout-2400912 double deck dryer Model (1).pdf",
        "url": "https://drive.google.com/file/d/1R5-_GZ2f8awjQe5JA4v4R-orHd2lwjVE/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for  JL-250III servo softgel production line with online dryer-240912.pdf",
        "url": "https://drive.google.com/file/d/1x_OEJkv6l5UPOjRrfpYbUr1odHyimW76/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "JL150III softgel production line layout with double deck tumbler dryer-2409151 Model (1).pdf",
        "url": "https://drive.google.com/file/d/12vna5fiVaqcxeIFeVaD_a-d7QqkCLOF0/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "JL100II softgel production line layout with double deck tumbler dryer-240915 Model (1).pdf",
        "url": "https://drive.google.com/file/d/1RSKo1fuXMTpYy9kpj8p5WCLmXzyLy8aE/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "JLGZ-70 Intelligent Dehumidification Tumble Dryer .pdf",
        "url": "https://drive.google.com/file/d/1HZ4OLTApC86u3p_2TfO5aq8OSV3OM-ku/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "auxiliary equipment holder-240712.pdf",
        "url": "https://drive.google.com/file/d/16PnlSjxvrPsdtZDwEuanGw6hqZgxNTGm/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "schematic of 1000L gel melting system 1 (1).pdf",
        "url": "https://drive.google.com/file/d/1LZe2Cbw2C337lS-frKCHio3I2vvGh9s1/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote┬áfor┬átable┬átop┬áRD┬ámachine-250312.doc",
        "url": "https://drive.google.com/file/d/1wnzuinUJb4Dvo7U3t4Ple5DzDtfcQ2Lv/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for  JL-250III servo softgel production line with smart dryer-250219.doc",
        "url": "https://drive.google.com/file/d/1P4C68RvW4zptnH2TcaiGF4gNdKzZPCfQ/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Quote for  JL-250III servo softgel production line drying trays-250219.doc",
        "url": "https://drive.google.com/file/d/19pwBhvGp7V4odQPdZV5lJjKEd4ozgftm/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SW-320  Protein Powder Doypack Pouch Packing Machine.pdf",
        "url": "https://drive.google.com/file/d/1p9YSqRj_xuy0uPayLDcSCzrfHREra5SF/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo SOFTECH250.xlsx",
        "url": "https://drive.google.com/file/d/1jCGadjyRhWQT2xeyb9iimVKNab-qJoOO/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "0608-Quotation of Sleeve labeling machine.pdf",
        "url": "https://drive.google.com/file/d/10qL29STplXeb0_WoDCrC54UaXVRcLSy8/view?usp=sharing",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Confirmed quotation list of RG2-250C softgel encapsulation line. 230306.docx",
        "url": "https://drive.google.com/file/d/1R-Khiuvvdm1KQ3AdKsyEl0cVwnQCg-ge/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "F500-1 model Soap making production Line(capacity 300- 500KG per hour) catalogue.pdf",
        "url": "https://drive.google.com/file/d/1SusfQgeN84b188dgQgTjXVCwGunDmsVP/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotação em Reais100-300kg.doc",
        "url": "https://drive.google.com/file/d/1nmctqLe_U52m3KWYyr0Z8mmnLcXmiYU-/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2023Jan-cotation(100-300kg of standard).doc",
        "url": "https://drive.google.com/file/d/1bQA74pLbUBIeijnmMMtKJ1oLsl0HNgeM/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Cotação em Reais500KG-600KG .doc",
        "url": "https://drive.google.com/file/d/1gTA03IwneIYVw2_MQlSeWFuvVxltzkiN/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2023Jan-cotation(500-600kg of standard).doc",
        "url": "https://drive.google.com/file/d/1x6xIwBzP3q3T4ATiXkwmwkPEv9wBeHPf/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SW-200 Whey Protein Powder Zipper Doypack Pouch Automatic Packing Machine.pdf",
        "url": "https://drive.google.com/file/d/1HMvDJ3PRfjt7vr_BF9Yq_k_GhHFJQuQm/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo 10-2022.docx",
        "url": "https://drive.google.com/file/d/1RKa-PD_jRFST9DJt9h_M0XVsl2zsVpTL/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Pre├ºo RG2-200C.docx",
        "url": "https://drive.google.com/file/d/1pGqtdJjCjd7Nt2j_SuvMuTcbjMqPFSLk/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "RG2-250C Soft Gelatin Encapsulation Production Line catalogue.pdf",
        "url": "https://drive.google.com/file/d/135mMi_g08koWaB-e3Qvl-yy-IkAAG9Lg/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "RG2-200C Soft Gelatin Encapsulation Production Line catalogue (1).pdf",
        "url": "https://drive.google.com/file/d/1NwfXByOisMLC4zKo0NWSjHOoG78IbBB7/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "2022May-Quotation of Powder packaging machine unit.docx",
        "url": "https://drive.google.com/file/d/1wP7WxHUkiOf8C40HEd0Lf_eBuJdOVywW/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SP8-250B Rotary Packing Machine - Tecfag.pdf",
        "url": "https://drive.google.com/file/d/1qpLrCPLm387e0UJZntG4NrtYjmO7HjRE/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SP8-250B Rotary Packing Machine - Tecfag.doc",
        "url": "https://drive.google.com/file/d/1ykc42tXD9s1SOKwAmkOfuYiZ1X3W4Bqs/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "GD8-250B Rotary Packing Machine.doc",
        "url": "https://drive.google.com/file/d/1Tiv4DQu5J_F70WLCUGOZ2AOeshmG2xwA/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "price RG2-250C.docx",
        "url": "https://drive.google.com/file/d/1BoA1fe0Src4Fe9uxuKpg6HxOGqUCA7sY/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "RG250 softgel encapsulation line. quotation list. 220225.docx",
        "url": "https://drive.google.com/file/d/1cAyIveLMKRE1xT1mn7Ytv6tDU0HO5CJr/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "RG0.8-110 COTA├ç├éO complete sofgel encapsulation line.docx",
        "url": "https://drive.google.com/file/d/1-it-2zUSkRDiD_vDj2gDBIltqxWBWdCo/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SHL.1582ÕìºÕ╝ÅÞ┤┤µáçµ£║.PDF.pdf",
        "url": "https://drive.google.com/file/d/1nCdQs8QMHlhvM2iHzpbS7qv16-dcAyda/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Bottle packaging production line catalouge.pdf",
        "url": "https://drive.google.com/file/d/1QsxoB7h3ourZILikVKsx5dPeN1vm5xbB/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPP260H2 Automatic tablet capsule softgel blister packing machine.pdf",
        "url": "https://drive.google.com/file/d/1lzevToUJSC_p0KSpXan22vvbf5tucwGk/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPH260 blister machine and ZH-260 High Speed Automatic Continously Cartoning Machine catalogue.pdf",
        "url": "https://drive.google.com/file/d/1_25D-6Wpw8vDu4dE6MA1RwZK4ITAj1eF/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "RG0.8-110 COTA├ç├éO complete sofgel encapsulation line.pdf",
        "url": "https://drive.google.com/file/d/1Ad9Pk6lcZrhIIFjnk6kKMQKu3QQN1xBk/view?usp=sharing",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "RG0.8-110 completo processo de produ├º├úo.pdf",
        "url": "https://drive.google.com/file/d/1pfIVg2J0hqcVE89985ttxVIYMINdEsyx/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "RG0 8-110c Normal production type soft encapsulation.pdf",
        "url": "https://drive.google.com/file/d/1iw7CPlr23d7xyRaFMGjp2FPyyWObRexa/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "RG0 8-110C R&D type Soft gel encapsulation line.pdf",
        "url": "https://drive.google.com/file/d/16J377-SiNY91RH-Ir9WvFVy0OY0O6Wx-/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DLZ-596 Model automatic.pdf",
        "url": "https://drive.google.com/file/d/1HUiD1yFkyEMgedfrz97MWMEkqiWL6Dhf/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DLZ-596 Automatic stretch film food vacuum packing machine for peanuts.doc",
        "url": "https://drive.google.com/file/d/1zhwoULjSxjW6s_uFwvHJNSRabrZHe1hJ/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DZL596 com sistema 2 balan├ºa cabe├ºas .mp4",
        "url": "https://drive.google.com/file/d/11CxreINbpan7-dl6CcjWE8ZB8IVoy4xp/view?usp=sharing",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Automatic disposable shoe cover making machine catalogue Tecfag.pdf",
        "url": "https://drive.google.com/file/d/1uqvTNThFnzM6SE6WtoLbr88lnkQBtzZi/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "Disposable head cover automatic cap making_machinecatalogue Tecfag.pdf",
        "url": "https://drive.google.com/file/d/1nRm9EmI4AKXwU5Mgwo0rjT3cmgicgIES/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "SHL-3520 Carton corner labeling machine catalogue n.doc",
        "url": "https://drive.google.com/file/d/1fmykyUYrE1SsH_wAeCzXEBreu3tZfdLg/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "CD-1680  and DZP600 paper card packing machine(1).pdf",
        "url": "https://drive.google.com/file/d/1iie2X_vhAK4LRcJ7sImk3fmA26267yam/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPP-120HÔûæ┬│├ÄÔûæÔòù┬ÀGMPÔòÜ┬ñ├ì├▒├ÄÔò®Ôö┤┬ñ.doc",
        "url": "https://drive.google.com/file/d/15Cf_LnEu7Zp_4tlWDXVXJUZoIM8MXYNR/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "QUOTATION- DPB-260H Flat-plate Automatic Blister Packing Machine 20190815.pdf",
        "url": "https://drive.google.com/file/d/1SRZCVkkF-KIblkext9i00Uq95Q043OFS/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPP80_140__250_ model blister packing machine.pdf",
        "url": "https://drive.google.com/file/d/1j-rRSz9Nel5C3azHRV0OOItpxU2BYnsp/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPP80L Automatic Blister Packing Machine for honey jam chocolate.pdf",
        "url": "https://drive.google.com/file/d/1S7a1uYyUXAIv1UdGegcvKADzTu74rSRq/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "quotation for DPM-SLM-B Automatic top side_labeling machine.pdf",
        "url": "https://drive.google.com/file/d/1-Mic5wJkzEPO0TJbCYu6pmg9ajxbbrZP/view?usp=drive_link",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "quotation of labelling machine20190111.xlsx",
        "url": "https://drive.google.com/file/d/1plabP8Xi3nysrXFrKcdDq7hpo-fOynsr/view",
        "notes": "Cotação comercial do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPT80 blister packing machine.pdf",
        "url": "https://drive.google.com/file/d/18nqJSZDCJxIXF3OuKsQeF4V-w-EIo9FM/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPB180 Automatic Blister Packing Machine. newÔÇØþÜäÕë»µ£¼.pdf",
        "url": "https://drive.google.com/file/d/1Mho4ByQD6k9NDpHNj1ADI_vMH5xurqyu/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPB-80 DQ,IQ,OQ,PQ1 (1).doc",
        "url": "https://drive.google.com/file/d/1QqVjA7VhHY3xQX1CWEOVmARgm95risYm/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPB140 Multifunctional Automatic Blister Packing Machine.pdf",
        "url": "https://drive.google.com/file/d/1vuZwi0IooxxdbllzFKE0SC2heJwjY_kc/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPB80 Small type blister packing machine.new.pdf",
        "url": "https://drive.google.com/file/d/1sKBBijICj0-sV-krwhUsmXjX4vQerURZ/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPB-420V 520V Fully Automatic Soft _Hard_ Plastic Vacuum Blister Packing....pdf",
        "url": "https://drive.google.com/file/d/1eXOPgngANrTq-j5yedDH4E8_mpfLFw50/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPB-420V 520V Fully Automatic Soft _Hard_ Plastic Vacuum Blister Packing Machine.pdf",
        "url": "https://drive.google.com/file/d/1uCXYIlAKK75fDx-vuMmtYi6WmQ3ahKTm/view?usp=drive_link",
        "notes": "Catálogo técnico do fornecedor GERAL."
    },
    {
        "supplier_name": "GERAL",
        "machine_category": "GERAL",
        "title": "DPB-420 Soft plastic Automatic Blister Packing Machine.doc",
        "url": "https://drive.google.com/file/d/1CS6J_vQ5gL-_HRpPteu-gKom2V8szuIe/view",
        "notes": "Catálogo técnico do fornecedor GERAL."
    }
];

    // 1. Primeiro passo: Cadastra rapidamente TODOS os metadados no banco se não existirem
    // Isso garante que apareçam no front-end na hora e evita timeouts de boot
    for (const item of seedData) {
        try {
            const existing = await dbGet('SELECT id FROM supplier_resources WHERE url = ?', [item.url]);
            if (!existing) {
                const sql = `INSERT INTO supplier_resources (
                    supplier_name, machine_category, title, url, notes, extracted_text, created_by, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
                await dbRun(sql, [
                    item.supplier_name,
                    item.machine_category,
                    item.title,
                    item.url,
                    item.notes,
                    'PENDING', // Sinaliza que precisa extrair o texto em segundo plano
                    'sistema',
                    new Date().toISOString()
                ]);
            }
        } catch (dbErr) {
            console.error(`[SEED] Erro ao salvar metadados de ${item.title}:`, dbErr.message);
        }
    }

    console.log('[SEED] Todos os metadados dos catálogos foram verificados/cadastrados.');

    // 2. Segundo passo: Processa a extração de texto em segundo plano (Worker Periódico)
    // Executa em segundo plano para evitar timeouts no Render e estouros de memória
    async function processPendingResources() {
        try {
            const pendingResources = await dbAll("SELECT id, title, url FROM supplier_resources WHERE extracted_text = 'PENDING'");
            if (pendingResources.length === 0) {
                return;
            }

            console.log(`[WORKER] Encontrados ${pendingResources.length} recursos pendentes de extração de texto. Iniciando processamento...`);

            for (const resInfo of pendingResources) {
                // Marca como processando para evitar reprocessamento concorrente
                await dbRun("UPDATE supplier_resources SET extracted_text = 'PROCESSING' WHERE id = ?", [resInfo.id]);

                try {
                    console.log(`[WORKER] Iniciando extração de texto de: ${resInfo.title}...`);
                    
                    let text = '';
                    const folderId = extractFolderId(resInfo.url);
                    const apiKey = process.env.GEMINI_API_KEY;
                    
                    if (folderId && apiKey) {
                        console.log(`[WORKER] Detectada pasta do Google Drive. FOLDER_ID: ${folderId}`);
                        const files = await listFilesInFolder(folderId, apiKey);
                        console.log(`[WORKER] Encontrados ${files.length} arquivos PDF na pasta.`);
                        
                        if (files.length === 0) {
                            text = 'Nenhum arquivo PDF encontrado nesta pasta pública do Google Drive.';
                        } else {
                            let concatenatedText = '';
                            for (const file of files) {
                                try {
                                    console.log(`[WORKER] Baixando arquivo da pasta: ${file.name}...`);
                                    const fileUrl = `https://drive.google.com/uc?export=download&id=${file.id}`;
                                    const fileBuffer = await downloadFile(fileUrl);
                                    const pdfData = await pdfParse(fileBuffer);
                                    concatenatedText += `=== ARQUIVO: ${file.name} ===\n${pdfData.text || ''}\n\n`;
                                    
                                    // Delay de 2 segundos para o garbage collector e evitar limites de taxa
                                    await new Promise(r => setTimeout(r, 2000));
                                } catch (fileErr) {
                                    console.warn(`[WORKER] Falha ao processar arquivo ${file.name} da pasta:`, fileErr.message);
                                    concatenatedText += `=== ARQUIVO: ${file.name} (FALHA NA LEITURA: ${fileErr.message}) ===\n\n`;
                                }
                            }
                            text = concatenatedText;
                        }
                    } else {
                        // Trata como arquivo individual
                        const directUrl = convertDriveUrl(resInfo.url);
                        const fileBuffer = await downloadFile(directUrl);
                        const pdfData = await pdfParse(fileBuffer);
                        text = pdfData.text || '';
                    }

                    await dbRun("UPDATE supplier_resources SET extracted_text = ? WHERE id = ?", [text, resInfo.id]);
                    console.log(`[WORKER] Sucesso! Texto extraído (${text.length} carac.) para: ${resInfo.title}`);
                } catch (extractErr) {
                    console.warn(`[WORKER] Falha ao extrair texto de ${resInfo.title}:`, extractErr.message);
                    const errorMsg = `FAILED: ${extractErr.message}`;
                    await dbRun("UPDATE supplier_resources SET extracted_text = ? WHERE id = ?", [errorMsg, resInfo.id]);
                }

                // Delay de 5 segundos entre recursos diferentes no loop do worker
                await new Promise(resolve => setTimeout(resolve, 5000));
            }
        } catch (err) {
            console.error('[WORKER] Erro no loop de extração de texto:', err.message);
        }
    }

    // Inicializa o worker executando uma vez após 10 segundos, e depois periodicamente a cada 30 segundos
    setTimeout(() => {
        processPendingResources();
        setInterval(processPendingResources, 30000);
    }, 10000);
}

// POST /api/supplier-resources - Cadastra novo recurso com extração automática de texto (restrito a Admin/Engenharia)
app.post('/api/supplier-resources', authenticateToken, restrictToEngineeringAndAdmin, async (req, res) => {
    const { supplier_name, machine_category, title, url, notes } = req.body;
    if (!supplier_name || !machine_category || !title || !url) {
        return res.status(400).json({ error: 'Os campos Fornecedor, Categoria de Máquina, Título e Link do Drive são obrigatórios.' });
    }

    try {
        const folderId = extractFolderId(url);
        let extracted_text = '';
        let isFolder = false;

        if (folderId) {
            isFolder = true;
            // Se for pasta, cadastramos como PENDING para processar em segundo plano e evitar timeouts HTTP
            extracted_text = 'PENDING';
        } else {
            // Se for arquivo individual, tenta processar imediatamente (comportamento síncrono herdado)
            const directDownloadUrl = convertDriveUrl(url);
            console.log(`[SUPPLIER API] Tentando extrair texto do link de download: ${directDownloadUrl}`);

            try {
                const fileBuffer = await downloadFile(directDownloadUrl);
                const pdfData = await pdfParse(fileBuffer);
                extracted_text = pdfData.text || '';
                console.log(`[SUPPLIER API] Sucesso! Texto extraído (${extracted_text.length} caracteres) do catálogo.`);
            } catch (parseErr) {
                console.warn(`[SUPPLIER API] Não foi possível extrair texto do PDF (o cadastro será feito apenas com metadados):`, parseErr.message);
            }
        }

        const sql = `INSERT INTO supplier_resources (
            supplier_name, machine_category, title, url, notes, extracted_text, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
        
        const created_at = new Date().toISOString();
        const created_by = req.user.username;

        await dbRun(sql, [supplier_name, machine_category, title, url, notes, extracted_text, created_by, created_at]);
        
        if (isFolder) {
            res.status(201).json({ message: 'Pasta cadastrada com sucesso! Os arquivos PDF estão sendo processados em segundo plano.' });
        } else {
            res.status(201).json({ message: 'Recurso cadastrado com sucesso e texto indexado!' });
        }
    } catch (err) {
        console.error('[SUPPLIER API] Erro ao cadastrar recurso:', err.message);
        res.status(500).json({ error: 'Erro ao cadastrar recurso na biblioteca técnica.' });
    }
});

// DELETE /api/supplier-resources/:id - Remove um recurso (restrito a Admin/Engenharia)
app.delete('/api/supplier-resources/:id', authenticateToken, restrictToEngineeringAndAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        await dbRun('DELETE FROM supplier_resources WHERE id = ?', [id]);
        res.json({ message: 'Recurso removido com sucesso!' });
    } catch (err) {
        console.error('[SUPPLIER API] Erro ao remover recurso:', err.message);
        res.status(500).json({ error: 'Erro ao remover recurso da biblioteca técnica.' });
    }
});

// PUT /api/supplier-resources/:id/sync - Agenda a sincronização de uma pasta/arquivo colocando em PENDING (restrito a Admin/Engenharia)
app.put('/api/supplier-resources/:id/sync', authenticateToken, restrictToEngineeringAndAdmin, async (req, res) => {
    const { id } = req.params;
    try {
        await dbRun("UPDATE supplier_resources SET extracted_text = 'PENDING' WHERE id = ?", [id]);
        res.json({ message: 'Sincronização agendada com sucesso! O robô fará o re-processamento em breve.' });
    } catch (err) {
        console.error('[SUPPLIER API] Erro ao sincronizar recurso:', err.message);
        res.status(500).json({ error: 'Erro ao agendar sincronização do recurso.' });
    }
});

// POST /api/supplier-resources/sync-folder - Sincronização rápida de pastas sem burocracia (restrito a Admin/Engenharia)
app.post('/api/supplier-resources/sync-folder', authenticateToken, restrictToEngineeringAndAdmin, async (req, res) => {
    const { url } = req.body;
    try {
        if (url && url.trim()) {
            const trimmedUrl = url.trim();
            const folderId = extractFolderId(trimmedUrl);
            if (!folderId) {
                return res.status(400).json({ error: 'Link de pasta do Google Drive inválido. Certifique-se de que contém /folders/ ou /drive/folders/.' });
            }
            
            // Verificar se a pasta já existe
            const existing = await dbGet('SELECT id FROM supplier_resources WHERE url = ?', [trimmedUrl]);
            if (existing) {
                await dbRun("UPDATE supplier_resources SET extracted_text = 'PENDING' WHERE id = ?", [existing.id]);
                return res.json({ message: 'Sincronização da pasta agendada com sucesso! O robô fará o processamento em segundo plano.' });
            } else {
                // Cadastrar automaticamente sem burocracia
                await dbRun(
                    `INSERT INTO supplier_resources (
                        supplier_name, machine_category, title, url, notes, extracted_text, created_by, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        'Drive Engenharia',
                        'GERAL',
                        'Pasta Sincronizada Rápida',
                        trimmedUrl,
                        'Pasta sincronizada via botão de Ação Rápida.',
                        'PENDING',
                        req.user ? req.user.username : 'sistema',
                        new Date().toISOString()
                    ]
                );
                return res.json({ message: 'Pasta cadastrada e sincronização agendada com sucesso!' });
            }
        } else {
            // Sincronização Global de todas as pastas existentes
            await dbRun(
                `UPDATE supplier_resources 
                 SET extracted_text = 'PENDING' 
                 WHERE url LIKE '%/folders/%' OR url LIKE '%/drive/folders/%'`
            );
            return res.json({ message: 'Sincronização global agendada para todas as pastas cadastradas!' });
        }
    } catch (err) {
        console.error('[SUPPLIER API] Erro na sincronização rápida:', err.message);
        res.status(500).json({ error: 'Erro ao processar sincronização rápida.' });
    }
});

// GET /api/gemini-test - Rota de diagnóstico para listar os modelos disponíveis para a chave do Gemini
app.get('/api/gemini-test', async (req, res) => {
    const geminiKey = req.query.key || process.env.GEMINI_API_KEY;
    if (!geminiKey) {
        return res.status(500).json({ error: 'A chave GEMINI_API_KEY não está configurada.' });
    }

    try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${geminiKey}`;
        https.get(url, (apiRes) => {
            let data = '';
            apiRes.on('data', (chunk) => data += chunk);
            apiRes.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    res.json(parsed);
                } catch (e) {
                    res.status(500).json({ error: 'Erro ao parsear resposta: ' + e.message, raw: data });
                }
            });
        }).on('error', (err) => {
            res.status(500).json({ error: 'Erro na requisição: ' + err.message });
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/supplier-resources/ai-search - Realiza busca semântica inteligente de catálogos com a API do Gemini
app.post('/api/supplier-resources/ai-search', authenticateToken, restrictToEngineeringAndAdmin, async (req, res) => {
    const { query } = req.body;
    if (!query || query.trim() === '') {
        return res.status(400).json({ error: 'Termo de busca não informado.' });
    }

    const geminiKey = process.env.GEMINI_API_KEY;
    if (!geminiKey) {
        return res.status(500).json({ error: 'A chave da API do Gemini não está configurada no servidor.' });
    }

    try {
        // Busca todos os catálogos que possuem texto extraído ou notas
        const resources = await dbAll('SELECT id, supplier_name, machine_category, title, url, notes, extracted_text FROM supplier_resources');
        
        if (resources.length === 0) {
            return res.json({ 
                answer: 'A biblioteca técnica está vazia no momento. Cadastre alguns catálogos ou cotações de fornecedores antes de realizar a pesquisa por IA.',
                references: [] 
            });
        }

        // --- PRÉ-FILTRO DE RELEVÂNCIA (RAG Ranker) ---
        // Tokeniza a busca do usuário em palavras-chave relevantes
        const searchWords = query.toLowerCase()
            .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // Remove acentos
            .replace(/[.,\/#!$%\^&\*;:{}=\-_`~()?]/g, "") // Remove pontuação
            .split(/\s+/)
            .filter(w => w.length > 2 && !['para', 'com', 'sem', 'uma', 'uns', 'dos', 'das', 'nas', 'nos', 'por', 'que', 'como', 'onde', 'qual', 'quais'].includes(w));

        // Pontua cada recurso de acordo com a proximidade e ocorrência das palavras-chave
        const scoredResources = resources.map(r => {
            let score = 0;
            const titleLower = (r.title || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
            const supplierLower = (r.supplier_name || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
            const notesLower = (r.notes || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
            const textLower = (r.extracted_text || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

            for (const word of searchWords) {
                if (supplierLower.includes(word)) score += 20;
                if (titleLower.includes(word)) score += 15;
                if (notesLower.includes(word)) score += 8;
                
                // Conta ocorrências no texto extraído do catálogo (máximo 15 ocorrências para não inflar muito)
                let idx = textLower.indexOf(word);
                let occurrences = 0;
                while (idx !== -1 && occurrences < 15) {
                    occurrences++;
                    score += 3;
                    idx = textLower.indexOf(word, idx + word.length);
                }
            }

            return { resource: r, score };
        });

        // Filtra apenas recursos que tiveram alguma relevância e ordena pelo score descendente
        let filteredResources = scoredResources
            .filter(sr => sr.score > 0)
            .sort((a, b) => b.score - a.score)
            .map(sr => sr.resource);

        if (filteredResources.length === 0) {
            // Fallback: se nada pontuou (ex: busca muito genérica), pega os 15 mais recentes cadastrados
            filteredResources = resources.slice(-15);
        } else {
            // Limita aos top 15 recursos mais relevantes para caber no limite de tokens do Gemini Free Tier
            filteredResources = filteredResources.slice(0, 15);
        }

        // Prepara o contexto dos recursos filtrados para enviar ao Gemini
        const resourcesContext = filteredResources.map((r) => {
            let textContent = r.extracted_text || '';
            // Ignora status internos de processamento/erro para não poluir o contexto do Gemini
            if (['PENDING', 'PROCESSING'].includes(textContent) || textContent.startsWith('FAILED:')) {
                textContent = '';
            }
            const snippet = (textContent || r.notes || '').substring(0, 4000); // 4k caracteres por catálogo
            return `[ID: ${r.id}] Fornecedor: ${r.supplier_name} | Título: ${r.title} | Categoria: ${r.machine_category} | Notas: ${r.notes || 'Sem observações'} | Conteúdo do Catálogo:\n${snippet}\n---`;
        }).join('\n\n');

        // Prompt de instrução estruturado para o Gemini
        const systemInstruction = `Você é o Assistente Técnico Inteligente da Tecfag Engenharia. Sua tarefa é ajudar os engenheiros a encontrar fornecedores e catálogos adequados para atender demandas de projetos específicos dos clientes.
Abaixo você receberá uma lista de documentos cadastrados na nossa biblioteca e a pergunta/necessidade do engenheiro.

Analise as especificações técnicas descritas em cada catálogo e decida quais fornecedores/catálogos podem atender à demanda.

Responda em formato JSON válido contendo exatamente dois campos:
1. "answer" (string): Uma resposta clara e profissional em português, justificando tecnicamente sua escolha e citando qual fornecedor e máquina atende, e por quê.
2. "references" (array de números): Lista com os IDs inteiros dos catálogos sugeridos que realmente servem para a demanda.

Responda APENAS com o objeto JSON puramente, sem formatação markdown de código (como \`\`\`json ... \`\`\`).`;

        const requestBody = {
            contents: [
                {
                    parts: [
                        { text: `${systemInstruction}\n\nLISTA DE DOCUMENTOS DISPONÍVEIS NA BIBLIOTECA:\n${resourcesContext}\n\nPERGUNTA/NECESSIDADE DO ENGENHEIRO:\n"${query}"` }
                    ]
                }
            ],
            generationConfig: {
                responseMimeType: "application/json",
                responseSchema: {
                    type: "OBJECT",
                    properties: {
                        answer: {
                            type: "STRING",
                            description: "Uma resposta clara e profissional em português, justificando tecnicamente sua escolha e citando qual fornecedor e máquina atende, e por quê."
                        },
                        references: {
                            type: "ARRAY",
                            items: {
                                type: "INTEGER"
                            },
                            description: "Lista com os IDs inteiros dos catálogos sugeridos que realmente servem para a demanda."
                        }
                    },
                    required: ["answer", "references"]
                }
            }
        };

        // Realiza requisição direta para a API do Gemini com mecanismo de fallback (tentativa dupla)
        const tryCallGemini = async (model) => {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestBody)
            });
            const data = await response.json();
            return { ok: response.ok, status: response.status, data };
        };

        const primaryModel = process.env.GEMINI_MODEL || 'gemini-flash-latest';
        let resData = await tryCallGemini(primaryModel);

        const isQuotaError = (resObj) => {
            if (!resObj.ok) {
                if (resObj.status === 429) return true;
                if (resObj.data && resObj.data.error) {
                    const msg = String(resObj.data.error.message || '').toLowerCase();
                    const code = resObj.data.error.code;
                    if (code === 429 || msg.includes('quota') || msg.includes('limit') || msg.includes('resource_exhausted')) {
                        return true;
                    }
                }
            }
            return false;
        };

        // Fallback automático se falhar por limite de cota/limite zero
        if (isQuotaError(resData) && primaryModel !== 'gemini-flash-lite-latest') {
            console.warn(`[GEMINI API WARNING] Limite excedido para o modelo ${primaryModel}. Acionando fallback para gemini-flash-lite-latest...`);
            resData = await tryCallGemini('gemini-flash-lite-latest');
        }

        if (!resData.ok) {
            console.error('[GEMINI API ERROR]', resData.data ? resData.data.error : 'Erro HTTP ' + resData.status);
            if (isQuotaError(resData)) {
                return res.status(429).json({
                    error: "🔴 Limite de leitura da IA temporariamente excedido devido ao tamanho dos manuais. Por favor, aguarde cerca de 30 segundos e tente pesquisar novamente."
                });
            }
            const errMsg = (resData.data && resData.data.error) ? resData.data.error.message : `Erro HTTP ${resData.status}`;
            return res.status(resData.status || 500).json({ error: `Erro na API do Gemini: ${errMsg}` });
        }

        const parsedResponse = resData.data;
        const rawText = parsedResponse.candidates[0].content.parts[0].text;
        
        // Helper para limpar formatações de markdown que a IA possa ter retornado no JSON
        let cleanText = rawText.trim();
        if (cleanText.startsWith('```')) {
            const lines = cleanText.split('\n');
            if (lines[0].startsWith('```')) lines.shift();
            if (lines[lines.length - 1].trim() === '```') lines.pop();
            cleanText = lines.join('\n').trim();
        }

        const result = JSON.parse(cleanText);
        
        // Cruza as referências de ID retornadas com os recursos reais do banco para enviar detalhes completos ao frontend
        const matchedRefs = resources.filter(r => (result.references || []).includes(r.id));
        
        res.json({
            answer: result.answer,
            references: matchedRefs.map(r => ({
                id: r.id,
                supplier_name: r.supplier_name,
                title: r.title,
                url: r.url,
                machine_category: r.machine_category
            }))
        });

    } catch (err) {
        console.error('[AI SEARCH API] Erro ao processar busca por IA:', err.message);
        res.status(500).json({ error: 'Erro interno ao processar busca com inteligência artificial.' });
    }
});

// POST /api/projects - Cria um novo projeto com receita_data
app.post('/api/projects', async (req, res) => {
    const { 
        code, client, contact, pm, diagnostico, sku, tech, serial, route, fase, checklist, prazos, 
        faseEntryDate, lastUpdate, machines, cnpj, contact_phone, contact_email, cnae_codigo, cnae_descricao, 
        receita_data, website, equipment_origin,
        crm_value, crm_source, crm_lost_reason, crm_task_title, crm_task_date, crm_last_comment_user, crm_last_interaction_date,
        project_name, sellers_json
    } = req.body;
    
    if (!code || !client || !sku || !pm || !cnpj) {
        return res.status(400).json({ error: 'Os campos Código, Cliente, CNPJ, SKU e Gerente (PM) são obrigatórios.' });
    }

    try {
        const exists = await dbGet('SELECT code FROM projects WHERE code = ?', [code]);
        if (exists) {
            return res.status(400).json({ error: 'Já existe um projeto cadastrado com o código ' + code });
        }

        // Limpeza preventiva de registros órfãos antigos para este código
        await dbRun('DELETE FROM comments WHERE projectCode = ?', [code]);
        await dbRun('DELETE FROM attachments WHERE projectCode = ?', [code]);
        await dbRun('DELETE FROM project_communications WHERE project_code = ?', [code]);
        await dbRun('DELETE FROM project_audit_trail WHERE projectCode = ?', [code]);
        await dbRun('DELETE FROM project_phase_history WHERE projectCode = ?', [code]);

        let finalChecklist = checklist ? (typeof checklist === 'string' ? JSON.parse(checklist) : { ...checklist }) : {};
        if (req.body.vendedor) {
            finalChecklist.diagnostico_user = req.body.vendedor;
        }
        if (!finalChecklist.diagnostico_user || finalChecklist.diagnostico_user === '-' || finalChecklist.diagnostico_user === '' || finalChecklist.diagnostico_user === 'S/V') {
            if (req.user && req.user.username && req.user.username !== 'admin') {
                finalChecklist.diagnostico_user = req.user.username;
            } else if (contact) {
                const cLower = contact.toLowerCase();
                if (cLower.includes('diana') || cLower.includes('vendas14')) finalChecklist.diagnostico_user = 'vendas';
                else if (cLower.includes('alex') || cLower.includes('vendas21')) finalChecklist.diagnostico_user = 'vendas1';
                else if (cLower.includes('jhordan') || cLower.includes('vendas4@')) finalChecklist.diagnostico_user = 'vendas2';
                else if (cLower.includes('nardeli') || cLower.includes('vendas17')) finalChecklist.diagnostico_user = 'vendas3';
                else if (cLower.includes('lucas') || cLower.includes('vendas19')) finalChecklist.diagnostico_user = 'vendas4';
                else if (cLower.includes('patricia') || cLower.includes('patrícia') || cLower.includes('vendas6')) finalChecklist.diagnostico_user = 'vendas6';
                else if (cLower.includes('gerente')) finalChecklist.diagnostico_user = 'gerente';
            }
        }

        let parsedSellersList = [];
        if (sellers_json) {
            try {
                parsedSellersList = typeof sellers_json === 'string' ? JSON.parse(sellers_json) : sellers_json;
                if (!Array.isArray(parsedSellersList)) parsedSellersList = [];
            } catch (e) {
                parsedSellersList = [];
            }
        }
        if (parsedSellersList.length > 0) {
            finalChecklist.sellers = parsedSellersList;
            if (!finalChecklist.diagnostico_user) {
                finalChecklist.diagnostico_user = parsedSellersList[0].legacy_key || parsedSellersList[0].email || parsedSellersList[0].name;
            }
        }

        const validationStatus = calculateProjectValidationStatus({ checklist: finalChecklist });
        const sql = `INSERT INTO projects (
            code, client, contact, pm, diagnostico, sku, tech, serial, route, fase, 
            checklist, prazos, faseEntryDate, lastUpdate, motivoPerda, machines,
            cnpj, contact_phone, contact_email, cnae_codigo, cnae_descricao, receita_data, website,
            equipment_origin, handover_signed,
            crm_value, crm_source, crm_lost_reason, crm_task_title, crm_task_date, crm_last_comment_user, crm_last_interaction_date,
            validation_status,
            project_name,
            sellers_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

        await dbRun(sql, [
            code,
            client,
            contact || '',
            pm,
            diagnostico,
            sku,
            tech,
            serial || '-',
            route || '-',
            fase || 1,
            JSON.stringify(finalChecklist),
            JSON.stringify(prazos || {}),
            faseEntryDate || new Date().toISOString(),
            lastUpdate || new Date().toISOString(),
            null,
            JSON.stringify(machines || []),
            cnpj,
            contact_phone || '',
            contact_email || '',
            cnae_codigo || '',
            cnae_descricao || '',
            receita_data ? (typeof receita_data === 'string' ? receita_data : JSON.stringify(receita_data)) : '{}',
            website || '',
            equipment_origin || 'Importação',
            crm_value !== undefined ? parseFloat(crm_value) : 0.0,
            crm_source || '',
            crm_lost_reason || '',
            crm_task_title || '',
            crm_task_date || '',
            crm_last_comment_user || '',
            crm_last_interaction_date || new Date().toISOString(),
            validationStatus,
            project_name || '',
            parsedSellersList.length > 0 ? JSON.stringify(parsedSellersList) : null
        ]);

        // Registrar entrada da primeira fase no histórico
        const initFase = fase || 1;
        const initEntryDate = faseEntryDate || new Date().toISOString();
        await dbRun('INSERT INTO project_phase_history (projectCode, fase, entryDate) VALUES (?, ?, ?)', [
            code,
            initFase,
            initEntryDate
        ]);

        // Registrar log de auditoria inicial
        const auditUser = req.user ? req.user.username : 'Desconhecido';
        await recordAuditLog(code, auditUser, `Criou o projeto para o cliente "${client}" (SKU: ${sku})`);

        sendWebhookNotification('CREATE', { code, client, pm, sku });

        // Se for PROJETOS_ESPECIAIS, adiciona comentários e alertas de customização de engenharia
        let isEspecial = false;
        if (diagnostico) {
            try {
                const parsed = typeof diagnostico === 'string' ? JSON.parse(diagnostico) : diagnostico;
                if (parsed && parsed.segment === 'PROJETOS_ESPECIAIS') {
                    isEspecial = true;
                }
            } catch(e) {}
        }

        if (isEspecial) {
            const commentMsg = '⚠️ ALERTA DE CUSTOMIZAÇÃO: Este escopo sairá do fluxo padrão e exigirá aprovação prévia da Engenharia de Projetos (Fernando). Não prometa prazos de entrega ou valores finais ao cliente nesta etapa. Status: Fila de Análise Técnica Pendente.';
            const commentDate = new Date().toISOString();
            await dbRun(`INSERT INTO comments (projectCode, user, message, dateAdded) VALUES (?, ?, ?, ?)`, [
                code,
                'Sistema Tecfag (IA)',
                commentMsg,
                commentDate
            ]);

            // Grava no log global de auditoria
            const timestamp = new Date().toLocaleTimeString() + ' ' + new Date().toLocaleDateString();
            await dbRun('INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)', [
                timestamp,
                '#f97316',
                `⚠️ ALERTA DE CUSTOMIZAÇÃO: Projeto especial <code>${code}</code> para o cliente <strong>${client}</strong> inserido. Direcionado para análise técnica da engenharia.`
            ]);

            // Broadcast de comentário em tempo real
            broadcastNotification('COMMENT_ADDED', {
                code,
                user: 'Sistema Tecfag (IA)',
                message: commentMsg
            });
        }

        res.status(201).json({ success: true, message: 'Projeto inserido com sucesso!' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao cadastrar projeto: ' + err.message });
    }
});

// PUT /api/projects/:code - Atualiza dados do projeto
app.put('/api/projects/:code', async (req, res) => {
    const { 
        sku, serial, route, fase, checklist, prazos, lastUpdate, motivoPerda, tech, machines, equipment_origin, handover_signed,
        crm_value, crm_source, crm_lost_reason, crm_task_title, crm_task_date, crm_last_comment_user, crm_last_interaction_date,
        setup_specs, pm, diagnostico, project_name,
        waiting_vendor, waiting_vendor_since, waiting_vendor_reason, paused_sla_seconds,
        spare_parts_recommendations,
        import_supplier, import_invoice_number, import_invoice_date, import_currency, import_total_fob_value,
        import_items,
        import_stage, import_fabrication_start_date, import_fabrication_end_date, import_container_id,
        import_vessel_name, import_bl_number, import_bl_date, import_etd_date, import_eta_port_date,
        import_eta_warehouse_date, import_actual_arrival_date, import_customs_regime, import_dta_number,
        import_eadi_entry_date, import_eadi_da_number, import_notes,
        import_transport_mode, import_courier_service, import_tracking_number,
        import_cbm, import_gross_weight, import_net_weight, import_packages_count, import_packages_type,
        is_archived, archived_at, delivery_invoice, delivery_date,
        danfe_number, danfe_date, danfe_value, danfe_access_key, danfe_items,
        commercial_proposal_data, commercial_alignment_summary,
        pending_issue, pending_issue_desc, pending_issue_since,
        sellers_json
    } = req.body;
    const { code } = req.params;

    try {
        const oldProject = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!oldProject) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }

        // Restrição de vendedor para edição
        if (req.user && req.user.role === 'VENDAS' && req.user.username !== 'vendas6' && req.user.username !== 'vendas6@tecfag.com.br') {
            let oldChecklist = {};
            try {
                oldChecklist = oldProject.checklist ? JSON.parse(oldProject.checklist) : {};
            } catch (e) {}
            const u = req.user.username.toLowerCase();
            const uEmail = (getUserEmail(u) || u).toLowerCase();
            const creator = (oldChecklist && oldChecklist.diagnostico_user) ? oldChecklist.diagnostico_user.toLowerCase() : '';
            const oldSellersArr = safeJsonParse(oldProject.sellers_json, []);
            const inSellersList = Array.isArray(oldSellersArr) && oldSellersArr.some(s => s && ((s.legacy_key && s.legacy_key.toLowerCase() === u) || (s.email && s.email.toLowerCase() === uEmail) || (s.name && s.name.toLowerCase() === u)));
            if (creator && creator !== u && creator !== uEmail && !inSellersList) {
                return res.status(403).json({ error: 'Acesso negado: Você não tem permissão para editar este projeto.' });
            }
        }

        // ETAPA 3: Mesclagem segura e atômica de checklist (evita perda concorrente de checkboxes)
        let oldChecklist = {};
        try { oldChecklist = oldProject.checklist ? JSON.parse(oldProject.checklist) : {}; } catch(e){}

        const incomingChecklist = checklist ? (typeof checklist === 'string' ? JSON.parse(checklist) : checklist) : {};
        let currentChecklist = { ...oldChecklist, ...incomingChecklist };

        // Se houver anexo de contrato registrado, assegura a flag de contrato
        if (!currentChecklist.contrato) {
            const contractAttach = await dbGet("SELECT id FROM attachments WHERE projectCode = ? AND phase = 'contrato' LIMIT 1", [code]);
            if (contractAttach) {
                currentChecklist.contrato = true;
            }
        }

        // Se o contrato/proposta estiver sendo marcado como assinado, reativa o projeto e garante aprovação comercial
        let effectiveMotivoPerda = motivoPerda !== undefined ? motivoPerda : oldProject.motivoPerda;
        if (currentChecklist.contrato) {
            currentChecklist.aprovacao = true;
            if (!motivoPerda && oldProject.motivoPerda) {
                effectiveMotivoPerda = null;
            }
        }

        // Calcula a fase canônica autoritativa pelo backend
        let canonicalFase = computeCanonicalProjectPhase({
            ...oldProject,
            ...req.body,
            motivoPerda: effectiveMotivoPerda,
            checklist: currentChecklist
        });

        // Garantir que proposta/contrato assinado para equipamento sob encomenda avance para Fase 3 (Proforma / Comex)
        const isNotLocal = (equipment_origin || oldProject.equipment_origin || 'Importação') !== 'Pronta Entrega (Estoque Local)';
        if (currentChecklist.contrato && isNotLocal && (!fase || parseInt(fase) < 8) && !effectiveMotivoPerda) {
            canonicalFase = Math.max(3, canonicalFase);
        }

        // Garantir que status explícito de perda/cancelamento, conclusão direta ou retorno para Fase 1 sejam respeitados se passados
        if (fase !== undefined && parseInt(fase) === 8) canonicalFase = 8;
        if (effectiveMotivoPerda) canonicalFase = 8;
        if (fase !== undefined && parseInt(fase) === 7 && (currentChecklist.sat || oldProject.is_archived === 1)) canonicalFase = 7;
        if (fase !== undefined && parseInt(fase) === 1) {
            // Permitir mover explicitamente para Fase 1 se não houver etapas de comex/importação ativas
            const hasStartedImport = !!(currentChecklist.proforma || currentChecklist.cambio_sinal || currentChecklist.swift_pagamento || oldProject.has_import_order);
            if (!hasStartedImport) {
                canonicalFase = 1;
            }
        }

        const oldFase = parseInt(oldProject.fase) || 1;
        let newFaseEntryDate = oldProject.faseEntryDate || new Date().toISOString();
        if (canonicalFase !== oldFase) {
            newFaseEntryDate = new Date().toISOString();
        }

        // --- SISTEMA DE AUDITORIA DE ALTERAÇÕES ---
        const auditUser = req.user ? req.user.username : 'Desconhecido';
        if (serial !== undefined && serial !== oldProject.serial) {
            await recordAuditLog(code, auditUser, `Alterou o Nº de Série de "${oldProject.serial || '-'}" para "${serial || '-'}"`);
        }
        if (route !== undefined && route !== oldProject.route) {
            await recordAuditLog(code, auditUser, `Alterou a Rota de "${oldProject.route || '-'}" para "${route || '-'}"`);
        }
        if (canonicalFase !== oldFase) {
            const faseNomesBrief = { 1: 'Viabilidade Técnica', 2: 'Pedido Fechado', 3: 'Proforma & Câmbio', 4: 'Fabricação Internacional', 5: 'Trânsito Marítimo & EADI', 6: 'Oficina & SAT', 7: 'Faturamento & Conclusão', 8: 'Cancelado' };
            await recordAuditLog(code, auditUser, `Mudou o projeto da fase "${faseNomesBrief[oldFase] || oldFase}" para "${faseNomesBrief[canonicalFase] || canonicalFase}"`);
        }
        if (tech !== undefined && tech !== oldProject.tech) {
            await recordAuditLog(code, auditUser, `Alterou o Técnico Responsável de "${oldProject.tech || '-'}" para "${tech || '-'}"`);
        }
        if (pm !== undefined && pm !== oldProject.pm) {
            await recordAuditLog(code, auditUser, `Alterou o Gerente Responsável de "${oldProject.pm || '-'}" para "${pm || '-'}"`);
        }
        if (equipment_origin !== undefined && equipment_origin !== oldProject.equipment_origin) {
            await recordAuditLog(code, auditUser, `Alterou a Origem do Equipamento de "${oldProject.equipment_origin || '-'}" para "${equipment_origin || '-'}"`);
        }
        if (handover_signed !== undefined && parseInt(handover_signed) !== parseInt(oldProject.handover_signed)) {
            const signedStatus = parseInt(handover_signed) === 1 ? 'Assinado' : 'Desassinado';
            await recordAuditLog(code, auditUser, `Alterou o status do Handover para "${signedStatus}"`);
        }
        if (checklist) {
            let oldChk = {};
            try { oldChk = oldProject.checklist ? JSON.parse(oldProject.checklist) : {}; } catch(e){}
            for (const key of Object.keys(checklist)) {
                if (checklist[key] !== oldChk[key]) {
                    if (key === 'diagnostico_user') {
                        await recordAuditLog(code, auditUser, `Reatribuiu o projeto do vendedor "${oldChk[key] || '-'}" para "${checklist[key] || '-'}"`);
                    } else if (key === 'diagnostico_date') {
                        // Não gera log de auditoria barulhento para a data do diagnóstico
                    } else {
                        const statusText = checklist[key] ? 'Concluído/Sim' : 'Pendente/Não';
                        const keyLabel = key.replace(/_/g, ' ');
                        await recordAuditLog(code, auditUser, `Alterou item do checklist "${keyLabel}" para "${statusText}"`);
                    }
                }
            }
        }
        if (setup_specs) {
            let oldSpecs = {};
            try { oldSpecs = oldProject.setup_specs ? JSON.parse(oldProject.setup_specs) : {}; } catch(e){}
            const specLabels = {
                frasco_tamanho: 'Tamanho/Tipo do Frasco',
                tampa_tamanho: 'Tamanho/Tipo da Tampa',
                espaco_disponivel: 'Espaço Físico / Sentido da Esteira',
                tensao_eletrica: 'Tensão Elétrica Requerida',
                ar_comprimido: 'Pressão Pneumática do Cliente',
                obs_startup: 'Notas Especiais de Setup'
            };
            for (const key of Object.keys(specLabels)) {
                if (setup_specs[key] !== undefined && setup_specs[key] !== oldSpecs[key]) {
                    await recordAuditLog(code, auditUser, `Alterou o parâmetro "${specLabels[key]}" de "${oldSpecs[key] || '-'}" para "${setup_specs[key] || '-'}"`);
                }
            }
        }
        
        if (diagnostico !== undefined && diagnostico !== oldProject.diagnostico) {
            let oldObs = '';
            let newObs = '';
            try {
                if (oldProject.diagnostico && oldProject.diagnostico.trim().startsWith('{')) {
                    oldObs = JSON.parse(oldProject.diagnostico).observations || '';
                } else {
                    oldObs = oldProject.diagnostico || '';
                }
                if (diagnostico && diagnostico.trim().startsWith('{')) {
                    newObs = JSON.parse(diagnostico).observations || '';
                } else {
                    newObs = diagnostico || '';
                }
            } catch(e) {
                oldObs = oldProject.diagnostico || '';
                newObs = diagnostico || '';
            }
            if (oldObs !== newObs) {
                await recordAuditLog(code, auditUser, `Alterou as observações do diagnóstico de "${oldObs}" para "${newObs}"`);
            }
        }
        // ------------------------------------------
        
        const validationStatus = calculateProjectValidationStatus({ checklist: currentChecklist });

        const canonicalImportStage = computeCanonicalImportStage({
            ...oldProject,
            ...req.body,
            checklist: currentChecklist
        });

        // ETAPA 1 DA ESTABILIZAÇÃO: Mapeamento dinâmico e seguro de campos (Fim definitivo de offset SQL)
        const updateFields = {
            serial: serial !== undefined ? serial : oldProject.serial,
            route: route !== undefined ? route : oldProject.route,
            fase: canonicalFase,
            checklist: JSON.stringify(currentChecklist),
            prazos: prazos ? JSON.stringify(prazos) : oldProject.prazos,
            lastUpdate: lastUpdate || new Date().toISOString(),
            motivoPerda: effectiveMotivoPerda,
            machines: machines ? JSON.stringify(machines) : oldProject.machines,
            equipment_origin: equipment_origin !== undefined ? equipment_origin : oldProject.equipment_origin,
            handover_signed: handover_signed !== undefined ? parseInt(handover_signed) : oldProject.handover_signed,
            crm_value: crm_value !== undefined ? parseFloat(crm_value) : oldProject.crm_value,
            crm_source: crm_source !== undefined ? crm_source : oldProject.crm_source,
            crm_lost_reason: crm_lost_reason !== undefined ? crm_lost_reason : oldProject.crm_lost_reason,
            crm_task_title: crm_task_title !== undefined ? crm_task_title : oldProject.crm_task_title,
            crm_task_date: crm_task_date !== undefined ? crm_task_date : oldProject.crm_task_date,
            crm_last_comment_user: crm_last_comment_user !== undefined ? crm_last_comment_user : oldProject.crm_last_comment_user,
            crm_last_interaction_date: crm_last_interaction_date !== undefined ? crm_last_interaction_date : oldProject.crm_last_interaction_date,
            faseEntryDate: newFaseEntryDate,
            setup_specs: setup_specs !== undefined 
                ? (typeof setup_specs === 'string' ? setup_specs : JSON.stringify(setup_specs))
                : oldProject.setup_specs,
            diagnostico: diagnostico !== undefined ? diagnostico : oldProject.diagnostico,
            validation_status: validationStatus,
            project_name: project_name !== undefined ? project_name : oldProject.project_name,
            import_supplier: import_supplier !== undefined ? import_supplier : oldProject.import_supplier,
            import_invoice_number: import_invoice_number !== undefined ? import_invoice_number : oldProject.import_invoice_number,
            import_invoice_date: import_invoice_date !== undefined ? import_invoice_date : oldProject.import_invoice_date,
            import_currency: import_currency !== undefined ? import_currency : (oldProject.import_currency || 'USD'),
            import_total_fob_value: import_total_fob_value !== undefined ? parseFloat(import_total_fob_value) : oldProject.import_total_fob_value,
            import_stage: (import_stage !== undefined && import_stage !== null && import_stage !== '') ? import_stage : (canonicalImportStage || oldProject.import_stage),
            import_fabrication_start_date: import_fabrication_start_date !== undefined ? import_fabrication_start_date : oldProject.import_fabrication_start_date,
            import_fabrication_end_date: import_fabrication_end_date !== undefined ? import_fabrication_end_date : oldProject.import_fabrication_end_date,
            import_container_id: import_container_id !== undefined ? import_container_id : oldProject.import_container_id,
            import_vessel_name: import_vessel_name !== undefined ? import_vessel_name : oldProject.import_vessel_name,
            import_bl_number: import_bl_number !== undefined ? import_bl_number : oldProject.import_bl_number,
            import_bl_date: import_bl_date !== undefined ? import_bl_date : oldProject.import_bl_date,
            import_etd_date: import_etd_date !== undefined ? import_etd_date : oldProject.import_etd_date,
            import_eta_port_date: import_eta_port_date !== undefined ? import_eta_port_date : oldProject.import_eta_port_date,
            import_eta_warehouse_date: import_eta_warehouse_date !== undefined ? import_eta_warehouse_date : oldProject.import_eta_warehouse_date,
            import_actual_arrival_date: import_actual_arrival_date !== undefined ? import_actual_arrival_date : oldProject.import_actual_arrival_date,
            import_customs_regime: import_customs_regime !== undefined ? import_customs_regime : (oldProject.import_customs_regime || 'IMPORTACAO_DIRETA'),
            import_dta_number: import_dta_number !== undefined ? import_dta_number : oldProject.import_dta_number,
            import_eadi_entry_date: import_eadi_entry_date !== undefined ? import_eadi_entry_date : oldProject.import_eadi_entry_date,
            import_eadi_da_number: import_eadi_da_number !== undefined ? import_eadi_da_number : oldProject.import_eadi_da_number,
            import_notes: import_notes !== undefined ? import_notes : oldProject.import_notes,
            import_transport_mode: import_transport_mode !== undefined ? import_transport_mode : (oldProject.import_transport_mode || 'MARITIMO'),
            import_courier_service: import_courier_service !== undefined ? import_courier_service : (oldProject.import_courier_service || null),
            import_tracking_number: import_tracking_number !== undefined ? import_tracking_number : (oldProject.import_tracking_number || null),
            import_items: import_items !== undefined ? (typeof import_items === 'string' ? import_items : JSON.stringify(import_items)) : oldProject.import_items,
            import_cbm: import_cbm !== undefined ? parseFloat(import_cbm) : (oldProject.import_cbm || 0),
            import_gross_weight: import_gross_weight !== undefined ? parseFloat(import_gross_weight) : (oldProject.import_gross_weight || 0),
            import_net_weight: import_net_weight !== undefined ? parseFloat(import_net_weight) : (oldProject.import_net_weight || 0),
            import_packages_count: import_packages_count !== undefined ? parseInt(import_packages_count) : (oldProject.import_packages_count || 0),
            import_packages_type: import_packages_type !== undefined ? import_packages_type : (oldProject.import_packages_type || 'Wooden Cases'),
            is_archived: is_archived !== undefined ? parseInt(is_archived) : (oldProject.is_archived || 0),
            archived_at: archived_at !== undefined ? archived_at : (oldProject.archived_at || null),
            delivery_invoice: delivery_invoice !== undefined ? delivery_invoice : (oldProject.delivery_invoice || null),
            delivery_date: delivery_date !== undefined ? delivery_date : (oldProject.delivery_date || null),
            danfe_number: danfe_number !== undefined ? danfe_number : (oldProject.danfe_number || null),
            danfe_date: danfe_date !== undefined ? danfe_date : (oldProject.danfe_date || null),
            danfe_value: danfe_value !== undefined ? parseFloat(danfe_value) : (oldProject.danfe_value || 0),
            danfe_access_key: danfe_access_key !== undefined ? danfe_access_key : (oldProject.danfe_access_key || null),
            danfe_items: danfe_items !== undefined ? (typeof danfe_items === 'string' ? danfe_items : JSON.stringify(danfe_items)) : (oldProject.danfe_items || null),
            commercial_proposal_data: commercial_proposal_data !== undefined ? (typeof commercial_proposal_data === 'string' ? commercial_proposal_data : JSON.stringify(commercial_proposal_data)) : (oldProject.commercial_proposal_data || null),
            commercial_alignment_summary: commercial_alignment_summary !== undefined ? (typeof commercial_alignment_summary === 'string' ? commercial_alignment_summary : JSON.stringify(commercial_alignment_summary)) : (oldProject.commercial_alignment_summary || null),
            pending_issue: pending_issue !== undefined ? pending_issue : (oldProject.pending_issue || 'NENHUMA'),
            pending_issue_desc: pending_issue_desc !== undefined ? pending_issue_desc : (oldProject.pending_issue_desc || null),
            pending_issue_since: pending_issue_since !== undefined ? pending_issue_since : (oldProject.pending_issue_since || null),
            sellers_json: sellers_json !== undefined
                ? (typeof sellers_json === 'string' ? sellers_json : JSON.stringify(sellers_json))
                : (oldProject.sellers_json || null)
        };

        if (pending_issue !== undefined && pending_issue !== oldProject.pending_issue) {
            await recordAuditLog(code, auditUser, `Alterou status de pendência de "${oldProject.pending_issue || 'NENHUMA'}" para "${pending_issue}". Detalhe: ${pending_issue_desc || '-'}`);
        }

        if (sku !== undefined) {
            updateFields.sku = sku;
            if (sku !== oldProject.sku) {
                await recordAuditLog(code, auditUser, `Alterou o SKU definitivo de "${oldProject.sku || '-'}" para "${sku}"`);
            }
        }
        if (tech !== undefined) updateFields.tech = tech;
        if (pm !== undefined) updateFields.pm = pm;
        if (waiting_vendor !== undefined) updateFields.waiting_vendor = waiting_vendor ? 1 : 0;
        if (waiting_vendor_since !== undefined) updateFields.waiting_vendor_since = waiting_vendor_since;
        if (waiting_vendor_reason !== undefined) updateFields.waiting_vendor_reason = waiting_vendor_reason;
        if (currentChecklist.contrato) {
            updateFields.waiting_vendor = 0;
            updateFields.waiting_vendor_since = null;
            updateFields.waiting_vendor_reason = null;
        }
        if (paused_sla_seconds !== undefined) updateFields.paused_sla_seconds = parseInt(paused_sla_seconds) || 0;
        if (spare_parts_recommendations !== undefined) {
            updateFields.spare_parts_recommendations = typeof spare_parts_recommendations === 'string' ? spare_parts_recommendations : JSON.stringify(spare_parts_recommendations);
        }

        const { sql, params } = buildDynamicUpdate('projects', updateFields, 'code = ?', [code]);
        const updateResult = await dbRun(sql, params);
        if (updateResult && updateResult.changes === 0) {
            console.warn(`[WARN UPDATE] Nenhuma linha foi alterada para o projeto ${code}. Verifique se o código existe.`);
        }

        // ETAPA 3: Sincronização Atômica com Comex & Estoque (stock_orders e stock_order_items)
        try {
            let linkedStockOrder = await dbGet('SELECT * FROM stock_orders WHERE project_code = ?', [code]);
            if (!linkedStockOrder && updateFields.import_invoice_number && String(updateFields.import_invoice_number).trim()) {
                linkedStockOrder = await dbGet('SELECT * FROM stock_orders WHERE invoice_number = ?', [String(updateFields.import_invoice_number).trim()]);
            }

            let parsedImportItems = [];
            if (updateFields.import_items) {
                try {
                    parsedImportItems = typeof updateFields.import_items === 'string' 
                        ? JSON.parse(updateFields.import_items) 
                        : updateFields.import_items;
                } catch(e) { parsedImportItems = []; }
            }

            if (linkedStockOrder) {
                const explicitInvoiceSync = !!(req.body && req.body._explicit_invoice_sync === true);
                const orderHasOfficialData = !!(linkedStockOrder.invoice_file_path || (parseFloat(linkedStockOrder.total_fob_value) > 0));
                const allowFinancialSync = explicitInvoiceSync || !orderHasOfficialData;

                const soFields = {};
                if (allowFinancialSync) {
                    if (updateFields.import_supplier) soFields.supplier_name = updateFields.import_supplier;
                    if (updateFields.import_invoice_number) soFields.invoice_number = updateFields.import_invoice_number;
                    if (updateFields.import_currency) soFields.currency = updateFields.import_currency;
                    if (updateFields.import_total_fob_value !== undefined && parseFloat(updateFields.import_total_fob_value) > 0) {
                        soFields.total_fob_value = updateFields.import_total_fob_value;
                    }
                    if (updateFields.import_stage) soFields.stage = updateFields.import_stage;
                }
                if (updateFields.import_container_id && !linkedStockOrder.container_id) soFields.container_id = updateFields.import_container_id;
                if (updateFields.import_customs_regime && !linkedStockOrder.customs_regime) soFields.customs_regime = updateFields.import_customs_regime;
                if (updateFields.import_dta_number && !linkedStockOrder.dta_number) soFields.dta_number = updateFields.import_dta_number;
                if (updateFields.import_eadi_entry_date && !linkedStockOrder.eadi_entry_date) soFields.eadi_entry_date = updateFields.import_eadi_entry_date;
                if (updateFields.import_eadi_da_number && !linkedStockOrder.eadi_da_number) soFields.eadi_da_number = updateFields.import_eadi_da_number;
                if (updateFields.import_notes && !linkedStockOrder.notes) soFields.notes = updateFields.import_notes;
                if (updateFields.import_transport_mode !== undefined && explicitInvoiceSync) soFields.transport_mode = updateFields.import_transport_mode;
                if (updateFields.import_courier_service !== undefined && explicitInvoiceSync) soFields.courier_service = updateFields.import_courier_service;
                if (updateFields.import_tracking_number !== undefined && explicitInvoiceSync) soFields.tracking_number = updateFields.import_tracking_number;
                if (!linkedStockOrder.project_code) soFields.project_code = code;

                if (Object.keys(soFields).length > 0) {
                    soFields.updated_at = new Date().toISOString();
                    const { sql: soSql, params: soParams } = buildDynamicUpdate('stock_orders', soFields, 'id = ?', [linkedStockOrder.id]);
                    await dbRun(soSql, soParams);
                }

                if (allowFinancialSync && Array.isArray(parsedImportItems) && parsedImportItems.length > 0) {
                    await syncStockOrderItems(linkedStockOrder.id, parsedImportItems, oldProject);
                } else if (!allowFinancialSync && parseFloat(linkedStockOrder.total_fob_value) > 0) {
                    // Mantém projects alinhado com o valor oficial da ordem em stock_orders (quando ordem única)
                    const otherPrjOrders = await dbAll('SELECT id FROM stock_orders WHERE project_code = ? AND id != ?', [code, linkedStockOrder.id]);
                    if (!otherPrjOrders || otherPrjOrders.length === 0) {
                        await dbRun('UPDATE projects SET import_total_fob_value = ? WHERE code = ?', [parseFloat(linkedStockOrder.total_fob_value), code]);
                    }
                }
            } else if (canonicalFase >= 3 && updateFields.import_invoice_number && updateFields.import_supplier) {
                // Criação automática de ordem Comex para projetos na Fase 3+ com fatura internacional
                let poNumber = 'PO-' + code;
                const existingPo = await dbGet('SELECT id FROM stock_orders WHERE po_number = ?', [poNumber]);
                if (existingPo) {
                    poNumber = 'PO-' + code + '-' + Date.now().toString().slice(-4);
                }
                const now = new Date().toISOString();
                const insertResult = await dbRun(`
                    INSERT INTO stock_orders (
                        po_number, project_code, client_name, supplier_name, invoice_number, 
                        currency, total_fob_value, stage, created_by, created_at, updated_at, notes, customs_regime, container_id,
                        transport_mode, courier_service, tracking_number
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PO_EMITIDA', ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `, [
                    poNumber, code, oldProject.client, updateFields.import_supplier, updateFields.import_invoice_number,
                    updateFields.import_currency || 'USD', updateFields.import_total_fob_value || 0,
                    req.user ? req.user.username : 'Sistema', now, now, updateFields.import_notes || ('Importação do projeto ' + code),
                    updateFields.import_customs_regime || 'EADI_BAURU', updateFields.import_container_id || null,
                    updateFields.import_transport_mode || 'MARITIMO', updateFields.import_courier_service || null, updateFields.import_tracking_number || null
                ]);
                const newOrderId = insertResult.lastID;

                if (Array.isArray(parsedImportItems) && parsedImportItems.length > 0) {
                    await syncStockOrderItems(newOrderId, parsedImportItems, oldProject);
                }
            }
        } catch (comexSyncErr) {
            console.warn('[COMEX SYNC ERROR]', comexSyncErr.message);
        }

        // Obter projeto atualizado para mandar por e-mail se a fase mudou
        const updatedProject = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (canonicalFase !== oldFase) {
            const exitDate = new Date().toISOString();
            // Registrar saída da fase anterior no histórico
            const prevRecord = await dbGet('SELECT entryDate FROM project_phase_history WHERE projectCode = ? AND fase = ? AND exitDate IS NULL', [code, oldFase]);
            if (prevRecord) {
                const diffTime = Math.abs(new Date(exitDate) - new Date(prevRecord.entryDate));
                const durationDays = parseFloat((diffTime / (1000 * 60 * 60 * 24)).toFixed(2));
                await dbRun('UPDATE project_phase_history SET exitDate = ?, durationDays = ? WHERE projectCode = ? AND fase = ? AND exitDate IS NULL', [
                    exitDate,
                    durationDays,
                    code,
                    oldFase
                ]);
            }
            // Registrar entrada na nova fase no histórico
            await dbRun('INSERT INTO project_phase_history (projectCode, fase, entryDate) VALUES (?, ?, ?)', [
                code,
                canonicalFase,
                exitDate
            ]);

            // Disparar e-mail de notificação de forma assíncrona (sem travar a resposta HTTP)
            sendPhaseChangeEmail(updatedProject, oldFase, canonicalFase);

            // Disparar webhook
            sendWebhookNotification('PHASE_CHANGE', {
                code,
                client: updatedProject.client,
                oldFase,
                newFase: canonicalFase,
                user: req.user ? req.user.username : 'Desconhecido'
            });

            // Disparar notificação em tempo real via SSE
            broadcastNotification('PHASE_CHANGED', {
                code,
                client: updatedProject.client,
                oldFase,
                newFase: canonicalFase,
                user: req.user ? req.user.username : 'Desconhecido'
            });
        }

        if (updatedProject) {
            updatedProject.checklist = safeJsonParse(updatedProject.checklist, {});
            updatedProject.machines = safeJsonParse(updatedProject.machines, []);
            updatedProject.prazos = safeJsonParse(updatedProject.prazos, {});
            updatedProject.setup_specs = safeJsonParse(updatedProject.setup_specs, {});
            updatedProject.spare_parts_recommendations = safeJsonParse(updatedProject.spare_parts_recommendations, []);
            updatedProject.import_items = safeJsonParse(updatedProject.import_items, []);
        }

        res.json({ 
            success: true, 
            message: 'Projeto atualizado com sucesso!',
            fase: canonicalFase,
            project: updatedProject 
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao atualizar projeto: ' + err.message });
    }
});

// POST /api/projects/:code/handover - Registra a assinatura de handover do técnico (ALL ou TECNICO)
app.post('/api/projects/:code/handover', authenticateToken, async (req, res) => {
    const { code } = req.params;
    const { signed } = req.body;
    
    if (req.user.role !== 'ALL' && req.user.role !== 'TECNICO') {
        return res.status(403).json({ error: 'Acesso negado. Apenas técnicos ou administradores podem assinar o handover.' });
    }
    
    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }
        
        const signedVal = signed ? 1 : 0;
        await dbRun('UPDATE projects SET handover_signed = ?, lastUpdate = ? WHERE code = ?', [
            signedVal,
            new Date().toISOString(),
            code
        ]);
        
        const statusText = signedVal ? 'assinado e liberado' : 'desassinado';
        const logMsg = `<strong>[HANDOVER]</strong> O técnico <code>${req.user.username}</code> marcou o projeto <code>${code}</code> como <strong>${statusText}</strong> para expedição.`;
        await dbRun('INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)', [
            new Date().toISOString(),
            signedVal ? 'green' : 'yellow',
            logMsg
        ]);
        
        res.json({ success: true, message: `Handover ${statusText} com sucesso.`, handover_signed: signedVal });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao processar assinatura de handover: ' + err.message });
    }
});

// Helper para limpar e converter JSON retornado pelo Gemini (remove delimitadores de markdown)
function cleanAndParseJSON(text) {
    let cleaned = text.trim();
    if (cleaned.startsWith('```')) {
        // Remove ```json no início e ``` no fim
        cleaned = cleaned.replace(/^```json\s*/i, '');
        cleaned = cleaned.replace(/```\s*$/, '');
    }
    return JSON.parse(cleaned.trim());
}

// Helper para gerar o estudo de caso localmente (Fallback)
function generateLocalFallbackStudy(project) {
    let diagText = "";
    let segment = "";
    let diagLower = "";
    
    try {
        if (project.diagnostico && project.diagnostico.trim().startsWith('{')) {
            const parsed = JSON.parse(project.diagnostico);
            diagText = parsed.observations || "";
            segment = parsed.segment || "";
        } else {
            diagText = project.diagnostico || "";
        }
    } catch(e) {
        diagText = project.diagnostico || "";
    }
    
    diagLower = diagText.toLowerCase();
    
    const missing = [];
    
    // Regra de Produção Alvo
    if (!diagLower.includes('peças') && !diagLower.includes('batidas') && !diagLower.includes('por min') && !diagLower.includes('produção') && !diagLower.includes('hora')) {
        missing.push("Qual a produtividade horária ou por minuto esperada?");
    }
    
    // Regra de Utilidade (Tensão)
    if (!diagLower.includes('volt') && !diagLower.includes('220v') && !diagLower.includes('380v')) {
        missing.push("Qual a tensão elétrica disponível na fábrica (220V/380V)?");
    }
    
    // Regras por Segmento
    const isEnvasadora = segment === "ENVASADORA" || segment === "DOSADORA" || segment === "6" || segment === "4" || diagLower.includes('envas') || diagLower.includes('dosad');
    const isRotuladora = segment === "ROTULADORA" || segment === "9" || diagLower.includes('rotul') || diagLower.includes('etiquet');
    const isEmpacotadora = segment === "EMPACOTADORA" || segment === "5" || diagLower.includes('empacot') || diagLower.includes('sachê');
    
    if (isEnvasadora) {
        if (!diagLower.includes('viscos') && !diagLower.includes('líquid') && !diagLower.includes('pastos') && !diagLower.includes('densidad') && !diagLower.includes('pó') && !diagLower.includes('grão')) {
            missing.push("Como é a viscosidade do líquido ou o comportamento do pó?");
        }
    }
    
    if (isRotuladora) {
        if (!diagLower.includes('dimens') && !diagLower.includes('rótulo') && !diagLower.includes('largura') && !diagLower.includes('altura')) {
            missing.push("Quais as dimensões exatas e formatos dos rótulos?");
        }
        if (!diagLower.includes('frasco') && !diagLower.includes('garrafa') && !diagLower.includes('pote')) {
            missing.push("Quantos formatos de frascos serão rotulados?");
        }
    }
    
    if (isEmpacotadora) {
        if (!diagLower.includes('bobina') && !diagLower.includes('filme') && !diagLower.includes('largura')) {
            missing.push("Qual a largura máxima da bobina do filme ou dimensões do sachê?");
        }
    }

    const markdown = `
# Estudo de Caso & Escopo Técnico
**Código do Projeto:** ${project.code}
**Cliente:** ${project.client}
**Data de Emissão:** ${new Date().toLocaleDateString('pt-BR')}

---

### 1. Resumo do Desafio Comercial
Projeto iniciado pelo gerente ${project.pm} para atender a demanda descrita no diagnóstico técnico.
*   **Segmento/Linha de Produto:** ${segment || 'Equipamento Tecfag'}
*   **SKU de Referência:** ${project.sku || '-'}

### 2. Solução Recomendada & Dimensionamento
O projeto passará pelas fases de engenharia e produção física para validação do modelo de máquina Tecfag especificado. 
*   **Técnico Responsável:** ${project.tech || 'Não definido'}
*   **Número de Série:** ${project.serial || '-'}
*   **Roteamento Físico de Destino:** ${project.route || '-'}

### 3. Diretrizes de Validação Física (Oficina)
1.  **Testes de Insumos:** Confirmar correspondência dos gabaritos físicos com as amostras enviadas pelo cliente.
2.  **Verificação Elétrica:** Ajustar painel para a tensão de alimentação acordada.
3.  **Inspeção de Segurança:** Garantir integridade de acionamentos e proteções contra acidentes (NR12).

---
*Nota: Este é um escopo gerado localmente devido à ausência de chave de inteligência artificial ou erro de comunicação.*
    `;
    
    return {
        estudoCaso: markdown,
        perguntasFaltantes: missing
    };
}

// POST /api/projects/:code/ai-extract-specs - Extrai e infere especificações técnicas completas via Gemini AI
app.post('/api/projects/:code/ai-extract-specs', authenticateToken, async (req, res) => {
    const { code } = req.params;
    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }

        const apiKey = process.env.GEMINI_API_KEY;
        if (!apiKey || apiKey.trim() === '') {
            return res.status(400).json({ error: 'Chave GEMINI_API_KEY não configurada no servidor.' });
        }

        let diagParsed = {};
        if (project.diagnostico) {
            try {
                diagParsed = typeof project.diagnostico === 'string' ? JSON.parse(project.diagnostico) : project.diagnostico;
            } catch(e) {}
        }

        // Buscar anexos e comentários recentes para dar contexto completo à IA
        const attachments = await dbAll('SELECT original_name FROM attachments WHERE project_code = ?', [code]);
        const comments = await dbAll('SELECT user, comment FROM comments WHERE projectCode = ? ORDER BY id DESC LIMIT 10', [code]);

        const prompt = `
Você é o Engenheiro Chefe de Aplicação e Automação Industrial da Tecfag.
Sua missão é ler todos os dados cadastrais, diagnóstico comercial, variações de frascos/embalagens, desenhos técnicos anexados e observações do projeto e PREENCHER com máxima precisão técnica os campos da Ficha de Compra e Alinhamento Técnico de Engenharia da máquina.

--- DADOS DO PROJETO ---
Código: ${project.code}
Cliente: ${project.client}
Equipamento/SKU: ${project.sku || '-'}
Segmento: ${diagParsed.segment || '-'}
Parâmetros Técnicos Registrados: ${JSON.stringify(diagParsed.parameters || diagParsed.params || {})}
Infraestrutura Registrada: ${JSON.stringify(diagParsed.infra || {})}
Formatos e Variações de Frasco/Produto: ${JSON.stringify(diagParsed.variations || [])}
Observações Técnicas / Histórico: ${diagParsed.observations || '-'}
Arquivos/Desenhos Anexados: ${attachments.map(a => a.original_name).join(', ') || 'Nenhum'}
Comentários Recentes da Equipe: ${comments.map(c => `${c.user}: ${c.comment}`).join(' | ') || 'Nenhum'}

--- FORMATO DE RESPOSTA OBRIGATÓRIO (JSON PURO) ---
Retorne estritamente um JSON com a seguinte estrutura (infira valores realistas e técnicos com base nos dados do projeto; se não houver menção, use o padrão técnico adequado para a família do equipamento):
{
  "frasco_tamanho": "Dimensões dos frascos, potes ou insumos (Ex: Frasco 20ml Ø29.8x55mm PEAD | Frasco 30ml 36x22x78mm)",
  "formato_embalagem": "Geometria da embalagem (Ex: Cilíndrico e Reto / Plano / Cônico)",
  "tampa_tamanho": "Informações da tampa, fechamento ou solda (Ex: Tampa rosca Ø10.5mm / Selagem / Rótulo Envolvente)",
  "largura_bobina": "Largura da bobina de rótulo ou filme em mm (Ex: 70 mm / 320 mm)",
  "tensao_eletrica": "Tensão elétrica da fábrica (Ex: 220V Monofásico / 220V Trifásico / 380V)",
  "eletrica_frequencia": "Frequência (Ex: 60Hz)",
  "ar_comprimido": "Pressão de ar comprimido (Ex: 6 bar / Não requer)",
  "consumo_ar": "Consumo de ar em L/min (Ex: 150 L/min)",
  "aco_grau": "Material em contato com produto/estrutura (Ex: Aço Inox 304 / Inox 316L)",
  "polimento_grau": "Acabamento/rugosidade (Ex: Sanitário / Padrão Industrial)",
  "seguranca_nr12": "Atendimento à norma de segurança (Ex: Sim, portas intertravadas e parada de emergência)",
  "portas_seguranca": "Sensores de segurança (Ex: Sensores magnéticos codificados)",
  "espaco_disponivel": "Cadência/Produtividade alvo e layout (Ex: 167 frascos/min (10.000 un/h), esteira sentido E->D altura 850mm)",
  "obs_startup": "Recomendações técnicas de oficina para o setup, ferramental e testes práticos de validação (FAT/SAT)"
}
`;

        const modelName = process.env.GEMINI_MODEL || 'gemini-1.5-flash';
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
        const payload = {
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json" }
        };

        const response = await fetch(geminiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (!response.ok) {
            const errBody = await response.text();
            throw new Error(`Erro na API Gemini (${response.status}): ${errBody}`);
        }

        const data = await response.json();
        const rawJsonText = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
        const extractedSpecs = JSON.parse(rawJsonText);

        res.json({ success: true, specs: extractedSpecs });
    } catch(err) {
        console.error('[AI SPECS EXTRACTION ERROR]:', err.message);
        res.status(500).json({ error: 'Erro ao extrair especificações com IA: ' + err.message });
    }
});

// POST /api/projects/:code/generate-case-study - Gera o Estudo de Caso e valida escopo via Gemini ou Fallback
app.post('/api/projects/:code/generate-case-study', authenticateToken, async (req, res) => {
    const { code } = req.params;
    const { guidelines, currentScope } = req.body;
    
    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }
        
        if (project.diagnostico) {
            try {
                const parsed = typeof project.diagnostico === 'string' ? JSON.parse(project.diagnostico) : project.diagnostico;
                if (parsed && parsed.segment === 'PROJETOS_ESPECIAIS') {
                    return res.status(400).json({ error: '⚠️ ALERTA DE CUSTOMIZAÇÃO: Este escopo sairá do fluxo padrão e exigirá aprovação prévia da Engenharia de Projetos. Não prometa prazos de entrega ou valores finais ao cliente nesta etapa.' });
                }
            } catch(e) {}
        }
        
        // Deletar perguntas automáticas da IA anteriores deste projeto para limpar a linha do tempo
        await dbRun('DELETE FROM comments WHERE projectCode = ? AND user = ?', [code, 'Sistema Tecfag (IA)']);
        
        const apiKey = process.env.GEMINI_API_KEY;
        let result = null;
        let usedAI = false;
        
        if (apiKey && apiKey.trim() !== '') {
            try {
                let prompt = '';
                
                if (currentScope && currentScope.trim() !== '') {
                    // Refinamento/Reescrita contínua
                    prompt = `
Você é o Engenheiro de Aplicação Sênior da Tecfag, especialista em projetar, validar e instalar linhas de máquinas industriais de embalagem (seladoras, rotuladoras, dosadoras, termoformadoras, envolvedoras, empacotadoras).

Sua tarefa é REVISAR e REESCREVER o documento de "Estudo de Caso & Escopo Técnico" atual de acordo com a nova instrução de correção/refinamento inserida pelo usuário.

Instrução de correção/refinamento obrigatória:
"${guidelines || 'Refinar e melhorar a formatação do documento.'}"

Aqui está o documento de "Estudo de Caso & Escopo Técnico" atual que deve ser corrigido/reescrito:
${currentScope}

Regras para a reescrita:
- Aplique a instrução de correção mantendo todo o restante do conteúdo, parâmetros técnicos, limitações de campo e estrutura do documento original.
- Mantenha a formatação Markdown premium do documento para impressão em PDF.
- Não invente informações incompatíveis com as especificações gerais do projeto.
- Se a instrução exigir alteração de um componente ou material (ex: trocar esteira de lona para inox), certifique-se de que essa mudança seja refletida de forma consistente por todo o documento.

Responda ESTRITAMENTE em formato JSON com a seguinte estrutura (sem caracteres extras ou marcações de markdown fora do JSON):
{
  "estudoCaso": "Texto do estudo de caso corrigido e formatado em markdown com cabeçalhos, marcadores e tabelas",
  "perguntasFaltantes": []
}
`;
                } else {
                    // Geração inicial (opcionalmente guiada)
                    prompt = `
Você é o Engenheiro de Aplicação Sênior da Tecfag, especialista em projetar, validar e instalar linhas de máquinas industriais de embalagem (seladoras, rotuladoras, dosadoras, termoformadoras, envolvedoras, empacotadoras).

Analise os dados abaixo do Diagnóstico Técnico inserido pelo vendedor:
Projeto: ${project.code} - Cliente: ${project.client}
Produto/Insumos informados: ${project.diagnostico}
Especificações de Campo atuais: ${project.setup_specs || '{}'}

${guidelines && guidelines.trim() !== '' ? `Diretrizes técnicas obrigatórias adicionais a serem incorporadas na geração do documento:\n"${guidelines.trim()}"\n` : ''}

Com base nestes dados, você deve gerar:
1. Um documento de "Estudo de Caso & Escopo Técnico" formatado em Markdown premium para ser impresso em PDF. O documento deve ter:
   - Resumo do Projeto (Desafio do cliente)
   - Solução Proposta (Equipamentos recomendados e dimensionamento)
   - Parâmetros Críticos de Validação para a Oficina (o que o técnico deve simular fisicamente na oficina)
   - Infraestrutura e Limitações de Campo
2. Uma lista de perguntas de validação técnica que estão faltando nas informações do vendedor. 

REGRA CRÍTICA PARA AS PERGUNTAS:
- As perguntas devem ser ESTRITAMENTE relevantes para o tipo de máquina em questão. 
- NUNCA pergunte sobre dimensões de rótulos se o projeto for de uma seladora/empacotadora.
- NUNCA pergunte sobre viscosidade de líquidos se o projeto for de uma empacotadora de pós ou sólidos.
- NUNCA peça formatos de potes ou tampas se a máquina for uma seladora contínua de sacos.
- Se o vendedor já forneceu todas as informações cruciais para o funcionamento seguro desta máquina, deixe o array "perguntasFaltantes" totalmente vazio [].

Responda ESTRITAMENTE em formato JSON com a seguinte estrutura (sem caracteres extras ou marcações de markdown fora do JSON):
{
  "estudoCaso": "Texto do estudo de caso formatado em markdown com cabeçalhos, marcadores e tabelas",
  "perguntasFaltantes": ["Pergunta 1?", "Pergunta 2?"]
}
`;
                }

                const modelName = process.env.GEMINI_MODEL || 'gemini-flash-latest';
                const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
                const payload = {
                    contents: [{ parts: [{ text: prompt }] }],
                    generationConfig: { responseMimeType: "application/json" }
                };
                
                const response = await fetch(geminiUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                
                if (response.ok) {
                    const data = await response.json();
                    if (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts[0]) {
                        const rawText = data.candidates[0].content.parts[0].text;
                        result = cleanAndParseJSON(rawText);
                        usedAI = true;
                    }
                } else {
                    const errText = await response.text();
                    console.error(`[GEMINI API ERROR] Status ${response.status}: ${errText}`);
                }
            } catch (e) {
                console.error("Falha ao chamar API do Gemini, usando fallback local:", e);
            }
        }
        
        if (!result) {
            if (currentScope && currentScope.trim() !== '') {
                result = {
                    estudoCaso: currentScope + "\n\n*(Erro ao refinar via IA: As alterações solicitadas não puderam ser processadas no momento. Exibindo versão anterior)*",
                    perguntasFaltantes: []
                };
            } else {
                result = generateLocalFallbackStudy(project);
            }
        }
        
        // Postar perguntas faltantes automaticamente no Chat/Mural desativado (conforme solicitação do usuário)
        // Deixamos apenas a comunicação manual e o estudo de caso gerado.
        
        res.json({
            success: true,
            usedAI,
            estudoCaso: result.estudoCaso,
            perguntasFaltantes: result.perguntasFaltantes
        });
        
    } catch (err) {
        res.status(500).json({ error: 'Erro ao gerar estudo de caso: ' + err.message });
    }
});

// POST /api/projects/:code/generate-spare-parts - Gera lista recomendada de peças de reposição via IA
app.post('/api/projects/:code/generate-spare-parts', authenticateToken, async (req, res) => {
    const { code } = req.params;
    
    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }
        
        const apiKey = process.env.GEMINI_API_KEY;
        let recommendations = [];
        let usedAI = false;
        let geminiError = null;
        
        if (apiKey && apiKey.trim() !== '') {
            try {
                const prompt = `
Você é o Engenheiro de Aplicação e Especialista de Peças Sênior da Tecfag, com profundo conhecimento em máquinas de embalagem (seladoras, envasadoras, empacotadoras, datadores, termoformadoras).
Sua tarefa é analisar os dados abaixo de um projeto vendido e gerar uma lista técnica de peças de reposição sugeridas (itens consumíveis de desgaste ou peças críticas de reserva) para cobrir 1 ano de uso.

Dados do Equipamento do Projeto:
- Código do Projeto: "${project.code}"
- Cliente: "${project.client}"
- SKU do Equipamento: "${project.sku || 'Não cadastrado'}"
- Diagnóstico Técnico / Briefing: "${project.diagnostico || ''}"
- Especificações do Equipamento: ${project.setup_specs || '{}'}

Retorne ESTRITAMENTE um array JSON contendo as recomendações de peças de reposição. Cada item do array deve ser um objeto JSON com a seguinte estrutura:
{
  "part": "Nome amigável e técnico da peça em português",
  "quantity": "Quantidade recomendada (ex: '2 unidades', '1 rolo')",
  "priority": "Alta", "Média" ou "Baixa",
  "reason": "Explicação técnica clara de por que essa peça de desgaste/reserva é necessária"
}

Responda APENAS o JSON puro. Não adicione markdown, blocos de código (\`\`\`json) ou comentários.
`;
                
                const modelName = process.env.GEMINI_MODEL || 'gemini-flash-latest';
                const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
                const payload = {
                    contents: [{ parts: [{ text: prompt }] }],
                    generationConfig: { responseMimeType: "application/json" }
                };
                
                const response = await fetch(geminiUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                
                if (response.ok) {
                    const data = await response.json();
                    if (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts[0]) {
                        const rawText = data.candidates[0].content.parts[0].text;
                        const parsed = cleanAndParseJSON(rawText);
                        let extracted = null;
                        if (Array.isArray(parsed)) {
                            extracted = parsed;
                        } else if (parsed && typeof parsed === 'object') {
                            for (const key in parsed) {
                                if (Array.isArray(parsed[key])) {
                                    extracted = parsed[key];
                                    break;
                                }
                            }
                        }
                        if (Array.isArray(extracted)) {
                            recommendations = extracted;
                            usedAI = true;
                        } else {
                            geminiError = 'Formato de resposta do Gemini inválido.';
                        }
                    } else {
                        geminiError = 'Estrutura de resposta vazia do Gemini.';
                    }
                } else {
                    const errText = await response.text();
                    console.error(`[GEMINI SPARE PARTS ERROR] Status ${response.status}: ${errText}`);
                    geminiError = `Erro ${response.status}: ${errText}`;
                }
            } catch (e) {
                console.error("Falha ao chamar API do Gemini para peças de reposição:", e);
                geminiError = e.message;
            }
        } else {
            geminiError = 'Chave GEMINI_API_KEY não configurada ou vazia no servidor.';
        }
        
        // Fallback local se a IA não funcionar
        if (!usedAI || recommendations.length === 0) {
            recommendations = generateLocalFallbackSpareParts(project);
        }
        
        // Salvar recomendações no banco de dados
        const recommendationsStr = JSON.stringify(recommendations);
        await dbRun('UPDATE projects SET spare_parts_recommendations = ? WHERE code = ?', [recommendationsStr, code]);
        
        res.json({
            success: true,
            usedAI,
            recommendations,
            geminiError
        });
        
    } catch (err) {
        res.status(500).json({ error: 'Erro ao gerar peças de reposição: ' + err.message });
    }
});

// Helper de fallback local para peças de reposição
function generateLocalFallbackSpareParts(project) {
    const sku = (project.sku || '').toUpperCase();
    const diag = (project.diagnostico || '').toUpperCase();
    
    let parts = [
        { part: "Fusível de Proteção Elétrica", quantity: "5 unidades", priority: "Alta", reason: "Proteção de surto elétrico preventiva padrão de painel." }
    ];
    
    if (sku.includes('VACUO') || diag.includes('VACUO') || diag.includes('VÁCUO')) {
        parts.push({ part: "Óleo para Bomba de Vácuo (ISO VG 100)", quantity: "2 litros", priority: "Alta", reason: "Troca periódica necessária a cada 500 horas de uso para evitar desgaste da bomba." });
        parts.push({ part: "Fita de Teflon de Alta Temperatura", quantity: "2 rolos", priority: "Alta", reason: "Isolante térmico sobre a resistência que se desgasta com a temperatura de selagem." });
        parts.push({ part: "Borracha de Silicone da Barra de Selagem", quantity: "1 barra", priority: "Média", reason: "Desgaste mecânico e amassamento ao longo do ciclo de vácuo." });
        parts.push({ part: "Resistência de Selagem Plana de 8mm", quantity: "4 unidades", priority: "Média", reason: "Desgaste térmico natural sujeito a rompimento por fadiga." });
    } else if (sku.includes('SELADORA') || diag.includes('SELAR') || diag.includes('SELADORA')) {
        parts.push({ part: "Fita de Teflon de Alta Temperatura", quantity: "2 rolos", priority: "Alta", reason: "Proteção térmica contra queima direta da embalagem plástica." });
        parts.push({ part: "Resistência de Fio de Níquel Cromo", quantity: "4 unidades", priority: "Alta", reason: "Elemento de aquecimento consumível que rompe com ciclos contínuos." });
        parts.push({ part: "Borracha de Apoio de Silicone", quantity: "1 barra", priority: "Média", reason: "Amassamento e perda de uniformidade no ponto de pressão de selagem." });
    } else if (sku.includes('ENVASADORA') || diag.includes('ENVASE') || diag.includes('ENVASAR')) {
        parts.push({ part: "Anel de Vedação O-Ring de Viton/Silicone", quantity: "1 conjunto", priority: "Alta", reason: "Evita vazamento de produtos pastosos ou líquidos nos eixos e bicos." });
        parts.push({ part: "Bico Corta-Gotas de Inox", quantity: "1 unidade", priority: "Média", reason: "Pode sofrer entupimento ou acúmulo de crosta se a higienização falhar." });
        parts.push({ part: "Mola de Retorno de Pistão Pneumático", quantity: "2 unidades", priority: "Média", reason: "Sujeito a perda de elasticidade e fadiga após milhares de acionamentos." });
    } else if (sku.includes('ROTULADORA') || diag.includes('ROTULO') || diag.includes('ROTULAR')) {
        parts.push({ part: "Correia de Transmissão Sincronizadora", quantity: "1 unidade", priority: "Média", reason: "Desgaste de atrito nas polias de tracionamento de rótulos." });
        parts.push({ part: "Rolo Pressor de Silicone", quantity: "1 unidade", priority: "Alta", reason: "Item que pressiona o rótulo no frasco, sujeito a deformação ou ressecamento." });
        parts.push({ part: "Sensor Óptico de Contraste para Rótulos", quantity: "1 unidade", priority: "Baixa", reason: "Reserva de segurança para caso ocorra queima elétrica ou desalinhamento físico." });
    } else {
        // Padrão geral de peças de desgaste
        parts.push({ part: "Resistência de Reposição Geral", quantity: "2 unidades", priority: "Alta", reason: "Item térmico consumível comum em máquinas de embalagem." });
        parts.push({ part: "Fita Isolante de Teflon auto-adesiva", quantity: "1 rolo", priority: "Alta", reason: "Necessária em qualquer máquina que aplique calor e selagem." });
    }
    
    return parts;
}

// Auditor de Engenharia Tecfag - Validação Físico-Mecânica e Dimensional (Consultivo)
function getEngineeringErrors(segment, diagnostico, extraParams) {
    const errors = [];
    const diagLower = (diagnostico || '').toLowerCase();
    const params = extraParams || {};
    
    // 1. Auditoria Físico-Mecânica Consultiva
    const doser = params["Tipo de Alimentador/Dosador*"] || params["Equipamento de Dosagem Superior Acoplado*"] || "";
    const viscosity = params["Viscosidade / Fluidez do Produto*"] || "";
    const physicalChars = params["Características Físicas do Produto*"] || "";

    // Rosca Sem Fim para líquidos ou viscosos
    if (doser.includes("Rosca Sem Fim") || doser.includes("Rosca")) {
        const isLiquidViscosity = viscosity.includes("Líquido") || viscosity.includes("Água") || viscosity.includes("Mel") || viscosity.includes("Xarope") || viscosity.includes("Creme") || viscosity.includes("Shampoo") || viscosity.includes("Pasta");
        if (isLiquidViscosity) {
            errors.push("💡 NOTA DA ENGENHARIA (FASE 1): Rosca sem fim indicada para líquido/viscoso. A Engenharia ajustará para dosador por Pistão Pneumático ou Bomba na Fase 1.");
        } else if (physicalChars.includes("Pó seco / Fluidez livre") || physicalChars.includes("Fluidez livre") || diagLower.includes("fluidez livre") || diagLower.includes("grãos") || diagLower.includes("graos") || diagLower.includes("granulado")) {
            if (!viscosity.includes("Pó Fino") && !viscosity.includes("Pó Denso") && !viscosity.includes("Pó Granulado")) {
                errors.push("💡 NOTA DA ENGENHARIA (FASE 1): Produto com fluidez livre escorre por gravidade na rosca. A Engenharia avaliará dosador por calha vibratória na Fase 1.");
            }
        }
    }
    
    // Copo Volumétrico / Balança para pastas/líquidos
    if (doser.includes("Copo Volumétrico") || doser.includes("Balança Multicabeçote") || doser.includes("Balança de Caneca")) {
        const isLiquidViscosity = viscosity.includes("Líquido") || viscosity.includes("Água") || viscosity.includes("Mel") || viscosity.includes("Xarope") || viscosity.includes("Creme") || viscosity.includes("Shampoo") || viscosity.includes("Pasta");
        if (isLiquidViscosity) {
            errors.push("💡 NOTA DA ENGENHARIA (FASE 1): Copo volumétrico/balança selecionado para pastoso/líquido. A Engenharia ajustará para Pistão Pneumático na Fase 1.");
        }
    }

    // Pistão Pneumático para pós
    if (doser.includes("Pistão Pneumático") || doser.includes("Bomba de Pistão")) {
        if (physicalChars.includes("Pó seco") || diagLower.includes("pó seco") || diagLower.includes("po seco") || diagLower.includes("farinha") || diagLower.includes("amido")) {
            errors.push("💡 NOTA DA ENGENHARIA (FASE 1): Pistão pneumático para pó seco. A Engenharia ajustará para dosador de Rosca Sem Fim na Fase 1.");
        }
    }

    // 2. Dimensões
    const genericTerms = ['tamanhos variados', 'tamanho variado', 'variados', 'estimado', 'estimados', 'variado', 'tamanhos diversos', 'diversos tamanhos', 'medidas variadas', 'varias medidas', 'várias medidas'];
    let hasGenericDim = false;
    for (const term of genericTerms) {
        if (diagLower.includes(term)) {
            hasGenericDim = true;
        }
    }
    const hasExactMeasurements = /\d+\s*(?:mm|mil[ií]metros|cm|x\s*\d+)/i.test(diagLower);
    if (hasGenericDim && !hasExactMeasurements) {
        errors.push("💡 Dica para a próxima conversa com o cliente: tente obter as medidas aproximadas em milímetros (ex: 50x50x10 mm). A Engenharia definirá o molde na Fase 1.");
    }

    return errors;
}

// Helper de validação local de rascunhos (Comercial Amigável)
function localValidationFallback(segment, diagnostico, extraParams) {
    const missing = [];
    const satisfied = [];
    let score = 50; // Pontuação base
    const diagLower = (diagnostico || '').toLowerCase();
    const params = extraParams || {};

    // 1. Identificação do produto / aplicação
    const hasProduct = diagLower.length > 5 || params.product || params["Produto"] || params["Tipo de Produto"];
    if (hasProduct) {
        score += 20;
        satisfied.push("Aplicação / produto identificado");
    } else {
        missing.push("💡 Dica: Informe qual produto o cliente deseja embalar/produzir.");
    }

    // 2. Dimensões ou formato
    const hasDimensions = /\d+\s*(?:mm|cm|ml|g|kg|x\s*\d+)/i.test(diagLower) || 
                          Object.entries(params).some(([k, v]) => String(v).length > 0 && /\d+/.test(String(v)));
    if (hasDimensions) {
        score += 15;
        satisfied.push("Dimensões / volume aproximado especificado");
    } else {
        missing.push("💡 Dica: Informe as dimensões ou volume aproximado do produto.");
    }

    // 3. Cadência / Produção
    const hasProduction = /(?:\d+[\.,]?\d*|\d+)\s*(?:un|pe[çc]as?|potes?|sacos?|bpm|ppm|por hora|\/h|kg|batidas)/i.test(diagLower) ||
                          params["Produção Alvo*"] || params["Meta de Produção"];
    if (hasProduction) {
        score += 15;
        satisfied.push("Meta de produção / cadência informada");
    } else {
        missing.push("💡 Dica: Informe a produção desejada pelo cliente (un/hora ou kg/dia).");
    }

    if (score > 100) score = 100;
    let color = score >= 80 ? "green" : (score >= 50 ? "yellow" : "red");
    return { score, color, missing, satisfied };
}

async function executeCopilotValidation(segment, diagnostico, extraParams) {
    if (diagnostico) {
        diagnostico = diagnostico.split('\n')
            .filter(line => !line.includes('[PREENCHER') && !line.includes('[PREENCHER aqui]'))
            .join('\n');
    }
    const apiKey = process.env.GEMINI_API_KEY;
    let result = null;
    
    if (apiKey && apiKey.trim() !== '') {
        try {
            const prompt = `
Você é o Copiloto Consultivo de Vendas da Tecfag, especialista em apoiar a equipe comercial a registrar oportunidades e qualificar as necessidades de automação industrial dos clientes.

Sua tarefa é analisar o rascunho de informações inserido pelo vendedor e fornecer:
1. Uma nota de "Completude Comercial" (0 a 100).
2. Dicas construtivas e perguntas fáceis para a próxima conversa com o cliente (missing).
3. Pontos positivos já bem identificados (satisfied).

Segmento Selecionado: "${segment}"
Diagnóstico / Observações do Vendedor: "${diagnostico}"
Parâmetros Estruturados: ${JSON.stringify(extraParams)}

REGRA DE OURO - VISÃO COMERCIAL (NÃO EXIJA CÁLCULOS DE LABORATÓRIO):
O vendedor está cadastrando o lead. Ele NÃO é engenheiro mecânico e NÃO possui cálculos de:
- Pressão residual de vácuo em mbar ou capacidade da bomba em m³/h
- Consumo de ar comprimido em PCM ou litros/minuto, nem pressão em bar
- Micragem exata, número de camadas ou taxas OTR/WVTR de filmes flexíveis
- Rugosidade de solda Ra ou graus de proteção elétrica IP
NUNCA penalize ou cobre esses cálculos na nota de completude! A Engenharia da Tecfag cuidará disso na Fase 1.

CRITÉRIOS DE PONTUAÇÃO (COMPLETUDE COMERCIAL):
- Se o produto a ser embalado/dosado/misturado foi informado: +30 pontos
- Se as dimensões aproximadas ou formato foram informados: +25 pontos
- Se a cadência / produção desejada (un/h, kg/h, batidas/min) foi informada: +25 pontos
- Se a tensão elétrica aproximada (220V, 380V ou "A verificar") foi informada: +20 pontos
Se esses itens básicos estiverem informados, o score DEVE ser entre 85% e 100% (Verde)!

TRATAMENTO DE RESPOSTAS NEGATIVAS:
- Se o cliente ou vendedor escreveu "sem vácuo", "não se aplica", "não precisa de vácuo" ou similar, NUNCA aponte contradição nem exija bomba de vácuo ou gás MAP! Apenas registre como termoformagem/selagem por calor simples.

DICAS CONSTRUTIVAS:
Em "missing", nunca critique com mensagens agressivas. Formate como dicas úteis:
- "💡 Dica para a próxima conversa com o cliente: [dica amigável]"

Responda ESTRITAMENTE em formato JSON com a seguinte estrutura:
{
  "score": 90,
  "color": "green",
  "missing": ["💡 Dica útil 1", "💡 Dica útil 2"],
  "satisfied": ["Parâmetro bem especificado 1", "Parâmetro bem especificado 2"]
}
`;
            const modelName = process.env.GEMINI_MODEL || 'gemini-flash-latest';
            const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
            const payload = {
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { responseMimeType: "application/json" }
            };
            
            const response = await fetch(geminiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            
            if (response.ok) {
                const data = await response.json();
                if (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts[0]) {
                    const rawText = data.candidates[0].content.parts[0].text;
                    result = cleanAndParseJSON(rawText);
                }
            } else {
                const errText = await response.text();
                console.error(`[GEMINI DRAFT VALIDATE ERROR] Status ${response.status}: ${errText}`);
            }
        } catch (e) {
            console.error("Falha ao validar rascunho via Gemini:", e);
        }
    }
    
    if (segment === 'PROJETOS_ESPECIAIS') {
        return {
            score: 100,
            color: "green",
            missing: [
                "💡 Dica da Engenharia: Este escopo terá análise personalizada de Fernando na Fase 1 para definição de prazos e memorial descritivo."
            ],
            satisfied: [
                "Descrição da necessidade do cliente fornecida"
            ]
        };
    }

    if (!result) {
        result = localValidationFallback(segment, diagnostico, extraParams);
    }
    
    // Anexa notas consultivas sem zerar a nota de qualificação do vendedor
    const engineeringNotes = getEngineeringErrors(segment, diagnostico, extraParams);
    if (engineeringNotes.length > 0) {
        result.missing = [...engineeringNotes, ...(result.missing || [])];
    }
    
    return {
        score: result.score,
        color: result.color,
        missing: result.missing,
        satisfied: result.satisfied
    };
}

// POST /api/projects/validate-draft - Validação de rascunho de escopo técnico em tempo real
app.post('/api/projects/validate-draft', authenticateToken, async (req, res) => {
    const { segment, diagnostico, extraParams } = req.body;
    
    try {
        const validation = await executeCopilotValidation(segment, diagnostico, extraParams);
        res.json({
            success: true,
            ...validation
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao validar rascunho: ' + err.message });
    }
});

// Helper de extração local inteligente caso Gemini esteja indisponível
function localExtractIntakeFallback(rawText) {
    const text = rawText || '';
    
    // CNPJ
    let cnpj = null;
    const cnpjMatch = text.match(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/);
    if (cnpjMatch) {
        cnpj = cnpjMatch[0].replace(/\D/g, '');
    }

    // Telefone / WhatsApp
    let phone = null;
    const phoneMatch = text.match(/(?:\(?([1-9]{2})\)?\s*)?(?:(9\d{4})[-\s]?(\d{4})|(\d{4})[-\s]?(\d{4}))/);
    if (phoneMatch) {
        phone = phoneMatch[0].trim();
    }

    // Email
    let email = null;
    const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (emailMatch) {
        email = emailMatch[0].trim();
    }

    // Tensão
    let tension = 'Não Sabe';
    if (/380\s*v/i.test(text)) tension = '380V';
    else if (/220\s*v/i.test(text)) tension = '220V';

    // Dimensões
    let dimensions = '';
    const dimMatch = text.match(/\b\d+\s*x\s*\d+(?:\s*x\s*\d+)?(?:\s*(?:mm|cm|m))?\b/i);
    if (dimMatch) {
        dimensions = dimMatch[0].trim();
    }

    // Produção / Cadência
    let production = '';
    const prodMatch = text.match(/\b\d+[\.,]?\d*\s*(?:un(?:idades)?|pe[çc]as?|potes?|sacos?|bpm|ppm|por hora|\/h|kg(?:\/h)?)\b/i);
    if (prodMatch) {
        production = prodMatch[0].trim();
    }

    // Detecção de Segmento
    const lower = text.toLowerCase();
    let segment = 'PROJETOS_ESPECIAIS';
    if (lower.includes('misturador') || lower.includes('moinho') || lower.includes('ribbon')) segment = 'MISTURADORES';
    else if (lower.includes('cápsula') || lower.includes('capsula') || lower.includes('softgel')) segment = 'ENCAPSULADORAS';
    else if (lower.includes('goma') || lower.includes('gummy') || lower.includes('bala')) segment = 'GOMAS';
    else if (lower.includes('dosador') && (lower.includes('semi') || lower.includes('manual') || lower.includes('pedal'))) segment = 'DOSAGEM_SEMIAUTOMATICA';
    else if (lower.includes('flow pack') || lower.includes('flowpack') || lower.includes('vffs') || lower.includes('empacotad') || lower.includes('sachê') || lower.includes('sache')) segment = 'DOSAGEM_EMPACOTAMENTO';
    else if (lower.includes('envase') || lower.includes('envasadora') || lower.includes('líquido') || lower.includes('liquido') || lower.includes('suco') || lower.includes('frasco')) segment = 'ENVASE';
    else if (lower.includes('tampa') || lower.includes('rosqueadeira') || lower.includes('indução') || lower.includes('inducao')) segment = 'FECHAMENTO_TAMPAGEM';
    else if (lower.includes('vácuo') || lower.includes('vacuo') || lower.includes('termoform') || lower.includes('bandeja') || lower.includes('skin')) segment = 'VACUO_TERMOFORMADORAS';
    else if (lower.includes('rótulo') || lower.includes('rotulo') || lower.includes('rotuladora') || lower.includes('etiqueta')) segment = 'ROTULADORAS';
    else if (lower.includes('termoencolh') || lower.includes('seladora l') || lower.includes('túnel') || lower.includes('tunel') || lower.includes('enfard')) segment = 'TERMOENCOLHIVEL';
    else if (lower.includes('caixa') || lower.includes('fechadora de caixa') || lower.includes('paletiz')) segment = 'FINAL_LINHA';
    else if (lower.includes('seladora contínua') || lower.includes('seladora continua')) segment = 'SELADORAS_CONTINUAS';

    return {
        client: null,
        cnpj,
        contact_name: null,
        contact_phone: phone,
        contact_email: email,
        project_name: 'Projeto de Automação - ' + segment.replace(/_/g, ' '),
        segment,
        product: '',
        dimensions,
        production_target: production,
        tension,
        observations: text,
        sku_suggested: 'A DEFINIR PELA ENGENHARIA (FASE 1)'
    };
}

// POST /api/projects/ai-extract-intake - Extrai dados cadastrais e técnicos de texto livre (WhatsApp, notas) usando IA
app.post('/api/projects/ai-extract-intake', authenticateToken, async (req, res) => {
    const { text } = req.body;
    if (!text || typeof text !== 'string' || text.trim().length === 0) {
        return res.status(400).json({ error: 'Nenhum texto informado para extração.' });
    }

    const rawText = text.trim();
    const apiKey = process.env.GEMINI_API_KEY;
    let extracted = null;

    if (apiKey && apiKey.trim() !== '') {
        try {
            const prompt = `
Você é o assistente de inteligência artificial da Tecfag Automação Industrial.
Sua missão é ler uma anotação comercial, mensagem ou histórico de WhatsApp de uma conversa com um cliente e extrair os dados estruturados para preencher a abertura de um Novo Projeto no MRP.

Texto bruto recebido:
"""
${rawText}
"""

Extraia as seguintes informações e retorne ESTRITAMENTE em formato JSON (sem blocos markdown extras nem explicações):
{
  "client": "Nome ou Razão Social da Empresa do Cliente (se não informado, retorne null)",
  "cnpj": "CNPJ com 14 dígitos (apenas dígitos numéricos, se informado, senão null)",
  "contact_name": "Nome da pessoa de contato (se informado, senão null)",
  "contact_phone": "Telefone ou WhatsApp com DDD (se informado, senão null)",
  "contact_email": "E-mail de contato (se informado, senão null)",
  "project_name": "Nome descritivo e profissional para o projeto (Ex: Linha de Termoformagem Bandejas 50x50mm)",
  "segment": "Um dos seguintes exatos: MISTURADORES, ENCAPSULADORAS, GOMAS, DOSAGEM_SEMIAUTOMATICA, DOSAGEM_EMPACOTAMENTO, ENVASE, FECHAMENTO_TAMPAGEM, VACUO_TERMOFORMADORAS, ROTULADORAS, TERMOENCOLHIVEL, FINAL_LINHA, PROJETOS_ESPECIAIS, SELADORAS_CONTINUAS",
  "product": "O que será produzido ou embalado (Ex: Bandeja plástica, Sachê de café, Frasco com líquido)",
  "dimensions": "Dimensões ou volume informados (Ex: 50x50x10 mm, 500 ml)",
  "production_target": "Cadência ou produção desejada (Ex: 8.000 un/hora, 30 bpm)",
  "tension": "Tensão elétrica se mencionada ('220V', '380V' ou 'Não Sabe')",
  "observations": "Resumo limpo e profissional de todas as particularidades comerciais e necessidades do cliente.",
  "sku_suggested": "Sugestão inicial de SKU da Tecfag ou 'A DEFINIR PELA ENGENHARIA (FASE 1)'"
}
`;
            const modelName = process.env.GEMINI_MODEL || 'gemini-flash-latest';
            const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
            const payload = {
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { responseMimeType: "application/json" }
            };
            
            const response = await fetch(geminiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            
            if (response.ok) {
                const data = await response.json();
                if (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts[0]) {
                    const parsed = cleanAndParseJSON(data.candidates[0].content.parts[0].text);
                    if (parsed && typeof parsed === 'object') {
                        extracted = parsed;
                    }
                }
            } else {
                console.error(`[GEMINI EXTRACT INTAKE ERROR] Status: ${response.status}`);
            }
        } catch (e) {
            console.error('[AI EXTRACT INTAKE ERROR]', e);
        }
    }

    if (!extracted) {
        extracted = localExtractIntakeFallback(rawText);
    }

    res.json({
        success: true,
        extracted
    });
});

// GET /api/projects/:code/validate - Executa recálculo de validação do Copiloto para um projeto existente
app.get('/api/projects/:code/validate', authenticateToken, async (req, res) => {
    const { code } = req.params;
    
    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }
        
        let segment = "";
        let diagnostico = "";
        let extraParams = {};
        
        if (project.diagnostico) {
            try {
                if (project.diagnostico.trim().startsWith('{')) {
                    const parsed = JSON.parse(project.diagnostico);
                    segment = parsed.segment || "";
                    diagnostico = parsed.observations || "";
                    extraParams = Object.assign({}, parsed.parameters || {}, parsed.infra || {});
                    if (project.setup_specs) {
                        try {
                            const specsObj = typeof project.setup_specs === 'string' ? JSON.parse(project.setup_specs) : project.setup_specs;
                            extraParams = Object.assign(extraParams, specsObj);
                        } catch(e) {}
                    }
                } else {
                    diagnostico = project.diagnostico;
                }
            } catch(e) {
                diagnostico = project.diagnostico;
            }
        }
        
        const validation = await executeCopilotValidation(segment, diagnostico, extraParams);
        res.json({
            success: true,
            ...validation
        });
    } catch(err) {
        res.status(500).json({ error: 'Erro ao validar projeto: ' + err.message });
    }
});

// DELETE /api/projects/:code - Deleta permanentemente um projeto em cascata
app.delete('/api/projects/:code', async (req, res) => {
    const { code } = req.params;

    try {
        // Remover arquivos físicos dos anexos vinculados a este projeto
        const attachments = await dbAll('SELECT filePath FROM attachments WHERE projectCode = ?', [code]);
        attachments.forEach(att => {
            if (att.filePath) {
                const fullPath = path.join(__dirname, att.filePath.startsWith('/') ? att.filePath.slice(1) : att.filePath);
                if (fs.existsSync(fullPath)) {
                    try { fs.unlinkSync(fullPath); } catch (e) {}
                }
            }
        });

        // Remover arquivos físicos dos anexos de comentários
        const comments = await dbAll('SELECT attachmentPath FROM comments WHERE projectCode = ?', [code]);
        comments.forEach(c => {
            if (c.attachmentPath) {
                const fullPath = path.join(__dirname, c.attachmentPath.startsWith('/') ? c.attachmentPath.slice(1) : c.attachmentPath);
                if (fs.existsSync(fullPath)) {
                    try { fs.unlinkSync(fullPath); } catch (e) {}
                }
            }
        });

        // Deletar do banco (CASCATA remove registros de todas as tabelas filhas e ordens de importação)
        await dbRun('DELETE FROM stock_order_items WHERE order_id IN (SELECT id FROM stock_orders WHERE project_code = ?)', [code]);
        await dbRun('DELETE FROM stock_orders WHERE project_code = ?', [code]);
        await dbRun('DELETE FROM projects WHERE code = ?', [code]);
        await dbRun('DELETE FROM attachments WHERE projectCode = ?', [code]);
        await dbRun('DELETE FROM comments WHERE projectCode = ?', [code]);
        await dbRun('DELETE FROM project_communications WHERE project_code = ?', [code]);
        await dbRun('DELETE FROM project_audit_trail WHERE projectCode = ?', [code]);
        await dbRun('DELETE FROM project_phase_history WHERE projectCode = ?', [code]);

        sendWebhookNotification('DELETE', { code });
        res.json({ success: true, message: 'Projeto e todos os seus históricos excluídos com sucesso!' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao excluir projeto: ' + err.message });
    }
});

// ==========================================
// ENDPOINTS PARA GERENCIAMENTO DE CONCORRÊNCIA (LOCKS)
// ==========================================

const projectLocks = new Map(); // key: code, value: { username: string, expiresAt: number }

// Limpador automático de travas expiradas a cada 10 segundos
setInterval(() => {
    const now = Date.now();
    for (const [code, lock] of projectLocks.entries()) {
        if (lock.expiresAt < now) {
            projectLocks.delete(code);
        }
    }
}, 10000);

// POST /api/projects/:code/lock - Adquire ou renova uma trava de edição de projeto
app.post('/api/projects/:code/lock', (req, res) => {
    const { code } = req.params;
    const username = req.user.username;
    const now = Date.now();

    const currentLock = projectLocks.get(code);
    if (currentLock && currentLock.expiresAt > now && currentLock.username !== username) {
        return res.json({ success: false, lockedBy: currentLock.username });
    }

    // Lease de 15 segundos
    projectLocks.set(code, {
        username: username,
        expiresAt: now + 15000
    });

    res.json({ success: true });
});

// POST /api/projects/:code/unlock - Libera a trava de edição de um projeto
app.post('/api/projects/:code/unlock', (req, res) => {
    const { code } = req.params;
    const username = req.user.username;

    const currentLock = projectLocks.get(code);
    if (currentLock && currentLock.username === username) {
        projectLocks.delete(code);
    }

    res.json({ success: true });
});

// GET /api/projects/locks/active - Retorna todas as travas ativas no momento
app.get('/api/projects/locks/active', (req, res) => {
    const now = Date.now();
    const activeLocks = {};
    for (const [code, lock] of projectLocks.entries()) {
        if (lock.expiresAt > now) {
            activeLocks[code] = lock.username;
        }
    }
    res.json(activeLocks);
});

// ==========================================
// ENDPOINTS DA API DE LOGS DE AUDITORIA
// ==========================================

// GET /api/logs - Retorna todos os logs ordenados pelo mais recente
app.get('/api/logs', async (req, res) => {
    try {
        const rows = await dbAll('SELECT * FROM logs ORDER BY id DESC');
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao listar logs: ' + err.message });
    }
});

// POST /api/logs - Adiciona um novo log de auditoria
app.post('/api/logs', async (req, res) => {
    const { timestamp, color, text } = req.body;
    if (!timestamp || !color || !text) {
        return res.status(400).json({ error: 'Os campos timestamp, color e text são obrigatórios.' });
    }

    try {
        await dbRun('INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)', [
            timestamp, color, text
        ]);
        res.status(201).json({ success: true });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao registrar log: ' + err.message });
    }
});

// DELETE /api/logs - Limpa todos os logs de auditoria
app.delete('/api/logs', async (req, res) => {
    try {
        await dbRun('DELETE FROM logs');
        res.json({ success: true, message: 'Histórico de logs limpo com sucesso.' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao limpar logs: ' + err.message });
    }
});

// ==========================================
// ENDPOINTS DA API DE ANEXOS (FILE UPLOAD)
// ==========================================

// POST /api/attachments - Faz o upload de um arquivo vinculado a um projeto e etapa
app.post('/api/attachments', authenticateToken, upload.single('file'), async (req, res) => {
    const { projectCode, phase } = req.body;
    const file = req.file;

    if (!projectCode || !phase || !file) {
        // Remover arquivo se os campos obrigatórios estiverem ausentes
        if (file) {
            fs.unlinkSync(file.path);
        }
        return res.status(400).json({ error: 'Os campos projectCode, phase e o arquivo são obrigatórios.' });
    }

    // Impedir upload para cotacao para quem não for admin/gerente/compras
    if (phase === 'cotacao' && req.user.role !== 'ALL' && req.user.role !== 'GERENTE' && req.user.role !== 'COMPRAS') {
        if (file) {
            fs.unlinkSync(file.path);
        }
        return res.status(403).json({ error: 'Acesso negado: Apenas o Administrador ou o Gerente de Projetos podem anexar arquivos nesta etapa.' });
    }

    try {
        // Obter caminho relativo para servir via HTTP
        const relativePath = 'uploads/' + file.filename;

        // Se já existe um anexo nessa etapa para esse projeto, deletar o antigo antes de inserir (exceto no diagnóstico e setup que permitem múltiplos)
        if (phase !== 'diagnostico' && phase !== 'setup') {
            const existing = await dbGet('SELECT * FROM attachments WHERE projectCode = ? AND phase = ?', [projectCode, phase]);
            if (existing) {
                const oldFullPath = path.join(__dirname, existing.filePath);
                if (fs.existsSync(oldFullPath)) {
                    fs.unlinkSync(oldFullPath);
                }
                await dbRun('DELETE FROM attachments WHERE id = ?', [existing.id]);
            }
        }

        const runResult = await dbRun(`INSERT INTO attachments (
            projectCode, phase, fileName, fileType, filePath, dateAdded
        ) VALUES (?, ?, ?, ?, ?, ?)`, [
            projectCode,
            phase,
            file.originalname,
            file.mimetype,
            relativePath,
            new Date().toISOString()
        ]);

        const newRecord = await dbGet('SELECT * FROM attachments WHERE id = ?', [runResult.lastID]);
        
        // Autocura: Gravar cópia redundante no banco de dados SQLite
        await backupUploadedFileToDb(file.path, file.originalname, file.mimetype);
        const validChecklistSteps = [
            'diagnostico', 'customizacao', 'cotacao', 'fluxograma', 'planta_baixa',
            'aprovacao', 'contrato', 'proforma', 'cambio_sinal', 'swift_pagamento',
            'producao', 'embarque', 'pagamento', 'fedex', 'transporte_maritimo',
            'desembaraco', 'chegada_tecfag', 'vistoria', 'travas', 'direcionamento',
            'logistica_saida', 'startup', 'sat'
        ];
        if (validChecklistSteps.includes(phase)) {
            const prjRow = await dbGet('SELECT * FROM projects WHERE code = ?', [projectCode]);
            if (prjRow) {
                let prjChk = {};
                try { prjChk = JSON.parse(prjRow.checklist || '{}'); } catch(e){}
                prjChk[phase] = true;
                if (!prjChk[phase + '_user']) prjChk[phase + '_user'] = req.user ? (req.user.name || req.user.username) : 'Upload Anexo';
                if (!prjChk[phase + '_date']) prjChk[phase + '_date'] = new Date().toISOString();
                
                // Recalcula a nova fase do projeto de forma inteligente e automática
                const calculatedFase = calculateProjectPhase({ ...prjRow, checklist: prjChk });
                const currentFase = parseInt(prjRow.fase) || 1;
                // Não regredir fase se já estiver concluído (7) ou cancelado (8)
                const finalFase = (currentFase === 7 || currentFase === 8) ? currentFase : Math.max(currentFase, calculatedFase);

                await dbRun('UPDATE projects SET checklist = ?, fase = ?, lastUpdate = ? WHERE code = ?', [
                    JSON.stringify(prjChk), finalFase, new Date().toISOString(), projectCode
                ]);
            }
        }

        // Formatar filePath como URL absoluta para download
        res.status(201).json({
            ...newRecord,
            fileData: '/' + newRecord.filePath // Mapeia para download direto via express
        });
    } catch (err) {
        if (file && fs.existsSync(file.path)) {
            fs.unlinkSync(file.path);
        }
        res.status(500).json({ error: 'Erro ao salvar anexo: ' + err.message });
    }
});

// GET /api/attachments/:projectCode - Retorna todos os anexos de um projeto
app.get('/api/attachments/:projectCode', authenticateToken, async (req, res) => {
    try {
        let rows = await dbAll('SELECT * FROM attachments WHERE projectCode = ?', [req.params.projectCode]);

        // Incluir automaticamente DANFEs anexadas nas ordens de importação deste projeto (Doca Tecfag)
        try {
            const shortCode = req.params.projectCode.replace(/^PRJTEC0+/, 'PRJ');
            const linkedOrders = await dbAll(
                'SELECT id, po_number, supplier_name, nfe_number, nfe_file_path FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number = ? OR po_number LIKE ?',
                [req.params.projectCode, shortCode, `PO-${shortCode}`, `PO-${shortCode}-%`]
            );
            if (linkedOrders && linkedOrders.length > 0) {
                const orderIds = linkedOrders.map(o => o.id);
                const placeholders = orderIds.map(() => '?').join(',');
                const docaNfes = await dbAll(
                    `SELECT son.*, so.po_number, so.supplier_name 
                     FROM stock_order_nfes son
                     JOIN stock_orders so ON son.order_id = so.id
                     WHERE son.order_id IN (${placeholders})`,
                    orderIds
                );

                // Adiciona NF-es da tabela stock_order_nfes (como documentos de Importação / Doca)
                (docaNfes || []).forEach(nfe => {
                    if (nfe.file_path && !rows.some(r => r.filePath === nfe.file_path)) {
                        rows.push({
                            id: `doca-nfe-${nfe.id}`,
                            projectCode: req.params.projectCode,
                            phase: 'danfe_importacao',
                            fileName: nfe.file_name || `DANFE_NF_${nfe.nfe_number}.pdf`,
                            fileType: 'application/pdf',
                            filePath: nfe.file_path,
                            dateAdded: nfe.created_at,
                            isDocaNfe: true,
                            nfeNumber: nfe.nfe_number,
                            supplierName: nfe.supplier_name
                        });
                    }
                });

                // Adiciona DANFEs gravadas diretamente no registro principal da ordem
                linkedOrders.forEach(o => {
                    if (o.nfe_file_path && !rows.some(r => r.filePath === o.nfe_file_path)) {
                        rows.push({
                            id: `order-nfe-${o.id}`,
                            projectCode: req.params.projectCode,
                            phase: 'danfe_importacao',
                            fileName: `DANFE_NF_${o.nfe_number || o.po_number}.pdf`,
                            fileType: 'application/pdf',
                            filePath: o.nfe_file_path,
                            dateAdded: new Date().toISOString(),
                            isDocaNfe: true,
                            nfeNumber: o.nfe_number,
                            supplierName: o.supplier_name
                        });
                    }
                });
            }
        } catch (e) {
            console.warn('[ATTACHMENTS MERGE DOCA NFES]', e.message);
        }
        
        // Filtrar arquivo 4 da fase 1 (Cotação) para quem não for admin/gerente/diretor/compras
        if (req.user.role !== 'ALL' && req.user.role !== 'GERENTE' && req.user.role !== 'DIRETOR' && req.user.role !== 'COMPRAS') {
            rows = rows.filter(r => r.phase !== 'cotacao');
        }

        const formatted = rows.map(r => ({
            ...r,
            fileData: '/' + r.filePath // URL do arquivo para link HTML ou visualização
        }));
        res.json(formatted);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao listar anexos: ' + err.message });
    }
});

// DELETE /api/attachments/:id - Exclui um anexo pelo ID
app.delete('/api/attachments/:id', authenticateToken, async (req, res) => {
    try {
        const attachment = await dbGet('SELECT * FROM attachments WHERE id = ?', [req.params.id]);
        if (!attachment) {
            return res.status(404).json({ error: 'Anexo não encontrado.' });
        }

        // Impedir exclusão de cotação para quem não for admin/gerente/compras
        if (attachment.phase === 'cotacao' && req.user.role !== 'ALL' && req.user.role !== 'GERENTE' && req.user.role !== 'COMPRAS') {
            return res.status(403).json({ error: 'Acesso negado: Apenas o Administrador ou o Gerente de Projetos podem remover este anexo.' });
        }

        // Excluir arquivo físico
        const fullPath = getAbsoluteUploadPath(attachment.filePath);
        if (fullPath && fs.existsSync(fullPath)) {
            try { fs.unlinkSync(fullPath); } catch(e) {}
        }

        // Excluir registro do banco de dados e da tabela de backup redundante
        const fname = path.basename(attachment.filePath || '');
        if (fname) {
            await dbRun('DELETE FROM attachment_backups WHERE filename = ?', [fname]).catch(() => {});
        }
        await dbRun('DELETE FROM attachments WHERE id = ?', [req.params.id]);
        res.json({ success: true, message: 'Anexo excluído com sucesso.' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao excluir anexo: ' + err.message });
    }
});

// ===================================================
// SISTEMA DE SEGURANÇA E BACKUPS REDUNDANTES
// ===================================================

// Função para enviar o arquivo de banco de dados por e-mail (Backup Redundante)
async function sendDatabaseBackupEmail() {
    try {
        if (!fs.existsSync(dbPath)) {
            console.log('[BACKUP EMAIL] Arquivo de banco de dados não encontrado.');
            return false;
        }

        if (!process.env.SMTP_USER || !process.env.SMTP_HOST) {
            console.log('[BACKUP EMAIL] SMTP não configurado. Backup por e-mail ignorado.');
            return false;
        }

        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT) || 587,
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            },
            tls: {
                rejectUnauthorized: false
            }
        });

        const dateStr = new Date().toLocaleDateString('pt-BR');
        const mailOptions = {
            from: `"Tecfag MRP Backup" <${process.env.SMTP_USER}>`,
            to: 'gilson@tecfag.com.br',
            subject: `💾 [BACKUP AUTOMÁTICO] Banco de Dados MRP II Tecfag - ${dateStr}`,
            text: `Olá Gilson,\n\nSegue em anexo a cópia de segurança (backup físico) do banco de dados do sistema Tecfag MRP II referente ao dia ${dateStr}.\n\nPara restaurar o sistema em caso de sinistro, basta substituir o arquivo "tecfag_mrp.db" no diretório persistente do servidor por esta versão.\n\nAtenciosamente,\nSistema Tecfag MRP II`,
            attachments: [
                {
                    filename: `tecfag_mrp_backup_${new Date().toISOString().split('T')[0]}.db`,
                    path: dbPath
                }
            ]
        };

        await transporter.sendMail(mailOptions);
        console.log(`[BACKUP EMAIL] Cópia de segurança enviada com sucesso para gilson@tecfag.com.br`);
        return true;
    } catch (err) {
        console.error('[BACKUP EMAIL] Erro ao enviar cópia de segurança por e-mail:', err.message);
        return false;
    }
}

// Agendamento diário de backup por e-mail (a cada 24 horas)
setInterval(() => {
    console.log('[AGENDADOR] Executando rotina de backup diário por e-mail...');
    sendDatabaseBackupEmail();
}, 24 * 60 * 60 * 1000);

// Executa um backup 15 segundos após a inicialização do servidor para validar o canal de backup
setTimeout(() => {
    console.log('[AGENDADOR] Executando backup inicial de inicialização...');
    sendDatabaseBackupEmail();
}, 15000);

// GET /api/admin/backup/download - Permite baixar o arquivo físico .db do banco de dados (Apenas ALL e DIRETOR)
app.get('/api/admin/backup/download', authenticateToken, (req, res) => {
    if (req.user.role !== 'ALL' && req.user.role !== 'DIRETOR') {
        return res.status(403).json({ error: 'Acesso negado. Apenas administradores podem baixar o banco de dados.' });
    }

    if (!fs.existsSync(dbPath)) {
        return res.status(404).json({ error: 'Arquivo do banco de dados não encontrado no servidor.' });
    }

    res.download(dbPath, 'tecfag_mrp.db', (err) => {
        if (err) {
            console.error('[BACKUP DOWNLOAD] Erro ao transferir arquivo:', err.message);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Erro ao baixar o arquivo de banco de dados.' });
            }
        }
    });
});

// POST /api/admin/backup/send-email - Dispara manualmente o envio do backup por e-mail (Apenas ALL e DIRETOR)
app.post('/api/admin/backup/send-email', authenticateToken, async (req, res) => {
    if (req.user.role !== 'ALL' && req.user.role !== 'DIRETOR') {
        return res.status(403).json({ error: 'Acesso negado. Apenas administradores podem acionar backups.' });
    }

});

// =========================================================================
// ROTAS DO MÓDULO DE SUPPLY CHAIN & REPOSIÇÃO DE ESTOQUE (IMPORTAÇÃO)
// =========================================================================

// Configuração de upload para arquivos de Supply Chain (Invoices, Packing Lists, BL, Swift)
const supplyChainUpload = multer({
    storage: storage,
    limits: { fileSize: 100 * 1024 * 1024 } // 100MB
});

// GET /api/supply-chain/suppliers - Lista todos os fornecedores internacionais
app.get('/api/supply-chain/suppliers', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const suppliers = await dbAll('SELECT * FROM stock_suppliers ORDER BY name ASC');
        res.json(suppliers);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao buscar fornecedores: ' + err.message });
    }
});

// POST /api/supply-chain/suppliers - Cadastra novo fornecedor
app.post('/api/supply-chain/suppliers', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const {
        name, country, currency, lead_time_fabrication_days, lead_time_sea_days,
        lead_time_port_days, lead_time_warehouse_days, payment_terms_type,
        payment_terms_desc, project_payment_terms_type, project_payment_terms_desc,
        contact_person, contact_email, contact_phone, notes
    } = req.body;

    if (!name || name.trim() === '') {
        return res.status(400).json({ error: 'O nome do fornecedor é obrigatório.' });
    }

    try {
        const cleanTerms = payment_terms_type || '120_DAYS_BL';
        const cleanProjTerms = project_payment_terms_type ? project_payment_terms_type.trim() : null;
        const result = await dbRun(`INSERT INTO stock_suppliers (
            name, country, currency, lead_time_fabrication_days, lead_time_sea_days,
            lead_time_port_days, lead_time_warehouse_days, payment_terms_type,
            payment_terms_desc, project_payment_terms_type, project_payment_terms_desc,
            contact_person, contact_email, contact_phone, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            name.trim(), country || 'China', currency || 'USD',
            parseInt(lead_time_fabrication_days) || 40, parseInt(lead_time_sea_days) || 35,
            parseInt(lead_time_port_days) || 15, parseInt(lead_time_warehouse_days) || 3,
            cleanTerms, payment_terms_desc || getPaymentTermsDefaultDesc(cleanTerms),
            cleanProjTerms || null,
            cleanProjTerms ? (project_payment_terms_desc || getPaymentTermsDefaultDesc(cleanProjTerms)) : null,
            contact_person || '', contact_email || '', contact_phone || '',
            notes || '', new Date().toISOString()
        ]);

        const newSupplier = await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [result.lastID]);
        res.status(201).json(newSupplier);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao cadastrar fornecedor: ' + err.message });
    }
});

// PUT /api/supply-chain/suppliers/:id - Atualiza dados do fornecedor
app.put('/api/supply-chain/suppliers/:id', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const id = req.params.id;
    const {
        name, country, currency, lead_time_fabrication_days, lead_time_sea_days,
        lead_time_port_days, lead_time_warehouse_days, payment_terms_type,
        payment_terms_desc, project_payment_terms_type, project_payment_terms_desc,
        contact_person, contact_email, contact_phone, notes
    } = req.body;

    try {
        const existing = await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [id]);
        if (!existing) {
            return res.status(404).json({ error: 'Fornecedor não encontrado.' });
        }

        const nextTerms = payment_terms_type || existing.payment_terms_type;
        const nextTermsDesc = payment_terms_desc !== undefined
            ? payment_terms_desc
            : (payment_terms_type && payment_terms_type !== existing.payment_terms_type
                ? getPaymentTermsDefaultDesc(payment_terms_type)
                : existing.payment_terms_desc);

        const nextProjTerms = project_payment_terms_type !== undefined
            ? (project_payment_terms_type ? project_payment_terms_type.trim() : null)
            : existing.project_payment_terms_type;
        const nextProjTermsDesc = project_payment_terms_desc !== undefined
            ? project_payment_terms_desc
            : (project_payment_terms_type !== undefined
                ? (nextProjTerms ? getPaymentTermsDefaultDesc(nextProjTerms) : null)
                : existing.project_payment_terms_desc);

        await dbRun(`UPDATE stock_suppliers SET 
            name = ?, country = ?, currency = ?, lead_time_fabrication_days = ?,
            lead_time_sea_days = ?, lead_time_port_days = ?, lead_time_warehouse_days = ?,
            payment_terms_type = ?, payment_terms_desc = ?,
            project_payment_terms_type = ?, project_payment_terms_desc = ?,
            contact_person = ?, contact_email = ?, contact_phone = ?, notes = ?
            WHERE id = ?`, [
            name || existing.name, country || existing.country, currency || existing.currency,
            lead_time_fabrication_days !== undefined ? parseInt(lead_time_fabrication_days) : existing.lead_time_fabrication_days,
            lead_time_sea_days !== undefined ? parseInt(lead_time_sea_days) : existing.lead_time_sea_days,
            lead_time_port_days !== undefined ? parseInt(lead_time_port_days) : existing.lead_time_port_days,
            lead_time_warehouse_days !== undefined ? parseInt(lead_time_warehouse_days) : existing.lead_time_warehouse_days,
            nextTerms,
            nextTermsDesc,
            nextProjTerms,
            nextProjTermsDesc,
            contact_person !== undefined ? contact_person : existing.contact_person,
            contact_email !== undefined ? contact_email : existing.contact_email,
            contact_phone !== undefined ? contact_phone : existing.contact_phone,
            notes !== undefined ? notes : existing.notes,
            id
        ]);

        const updated = await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [id]);
        res.json(updated);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao atualizar fornecedor: ' + err.message });
    }
});

// DELETE /api/supply-chain/suppliers/:id - Exclui fornecedor
app.delete('/api/supply-chain/suppliers/:id', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const id = req.params.id;
    try {
        const hasOrders = await dbGet('SELECT id FROM stock_orders WHERE supplier_id = ? LIMIT 1', [id]);
        if (hasOrders) {
            return res.status(400).json({ error: 'Não é possível excluir este fornecedor pois existem ordens vinculadas a ele.' });
        }
        await dbRun('DELETE FROM stock_suppliers WHERE id = ?', [id]);
        res.json({ success: true, message: 'Fornecedor removido com sucesso.' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao excluir fornecedor: ' + err.message });
    }
});


// POST /api/projects/:code/archive-delivery - Finaliza projeto e arquiva no repositório de Pós-Venda
app.post('/api/projects/:code/archive-delivery', authenticateToken, async (req, res) => {
    const { code } = req.params;
    const { delivery_invoice, delivery_date, delivery_notes } = req.body || {};
    const user = req.user ? req.user.username : 'Sistema';
    const nowIso = new Date().toISOString();

    try {
        const prj = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!prj) return res.status(404).json({ error: 'Projeto não encontrado.' });

        const dDate = delivery_date || nowIso.split('T')[0];
        const dInvoice = delivery_invoice ? String(delivery_invoice).trim() : null;

        await dbRun(`
            UPDATE projects SET
                fase = 8,
                is_archived = 1,
                archived_at = ?,
                delivery_invoice = ?,
                delivery_date = ?,
                motivoPerda = NULL,
                lastUpdate = ?
            WHERE code = ?
        `, [nowIso, dInvoice, dDate, nowIso, code]);

        const logMsg = `🎉 [PROJETO FINALIZADO & ENTREGUE] Máquina expedida ao cliente. NF: ${dInvoice || 'S/N'}. Data: ${dDate}. Arquivado no Repositório de Pós-Venda.${delivery_notes ? ' Obs: ' + delivery_notes : ''}`;
        await recordAuditLog(code, user, logMsg);

        res.json({ success: true, message: 'Projeto finalizado e arquivado com sucesso no Pós-Venda!' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao arquivar projeto: ' + err.message });
    }
});

// POST /api/projects/:code/unarchive - Reabre projeto arquivado retornando para Fase 7 (Entrega)
app.post('/api/projects/:code/unarchive', authenticateToken, async (req, res) => {
    const { code } = req.params;
    const user = req.user ? req.user.username : 'Sistema';
    const nowIso = new Date().toISOString();

    try {
        const prj = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!prj) return res.status(404).json({ error: 'Projeto não encontrado.' });

        await dbRun(`
            UPDATE projects SET
                fase = 7,
                is_archived = 0,
                archived_at = NULL,
                lastUpdate = ?
            WHERE code = ?
        `, [nowIso, code]);

        await recordAuditLog(code, user, `🔄 Projeto reaberto do arquivo histórico e retornado para a Fase 4 (Entrega).`);
        res.json({ success: true, message: 'Projeto reaberto com sucesso!' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Erro ao reabrir projeto: ' + err.message });
    }
});

// POST /api/projects/:code/advance-import-stage - Avança etapa de importação do Card Único
app.post('/api/projects/:code/advance-import-stage', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const { code } = req.params;
    const user = req.user ? req.user.username : 'Sistema';
    const { target_stage } = req.body || {};
    const stages = ['PO_EMITIDA', 'EM_FABRICACAO', 'PACKING_LIST_EMBARQUE', 'NO_NAVIO', 'NO_PORTO_DESEMBARACO', 'ENTREPOSTADO_EADI', 'DOCA_GALPAO'];
    const stageLabels = {
        'PO_EMITIDA': '1. Proforma',
        'EM_FABRICACAO': '2. Em Fabricação no Exterior',
        'PACKING_LIST_EMBARQUE': '3. Packing List & Carga Pronta',
        'NO_NAVIO': '4. Em Trânsito Marítimo',
        'NO_PORTO_DESEMBARACO': '5. No Porto / Desembaraço',
        'ENTREPOSTADO_EADI': '6. Porto Seco (EADI Bauru)',
        'DOCA_GALPAO': '7. Entregue na Doca / Estoque Tecfag'
    };

    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) return res.status(404).json({ error: 'Projeto não encontrado.' });

        const currentStage = project.import_stage || (project.fase === 4 ? 'EM_FABRICACAO' : (project.fase === 5 ? 'ENTREPOSTADO_EADI' : 'PO_EMITIDA'));
        let nextStage;
        if (target_stage && stages.includes(target_stage)) {
            nextStage = target_stage;
        } else {
            const idx = stages.indexOf(currentStage);
            if (idx === -1 || idx >= stages.length - 1) {
                return res.status(400).json({ error: 'A ordem já está na etapa final.' });
            }
            if (currentStage === 'NO_PORTO_DESEMBARACO') {
                nextStage = (project.import_customs_regime === 'EADI_BAURU') ? 'ENTREPOSTADO_EADI' : 'DOCA_GALPAO';
            } else {
                nextStage = stages[idx + 1];
            }
        }

        const now = new Date().toISOString();
        let actualArrival = project.import_actual_arrival_date;
        let newFase = project.fase;

        let updatedChecklist = {};
        try {
            updatedChecklist = JSON.parse(project.checklist || '{}');
        } catch (e) {}

        if (nextStage === 'DOCA_GALPAO') {
            actualArrival = now.split('T')[0];
            newFase = 6; // Retorna à Oficina, Setup & SAT no Quadro de Projetos!
            ['producao', 'embarque', 'pagamento', 'fedex', 'transporte_maritimo', 'desembaraco', 'chegada_tecfag'].forEach(k => {
                updatedChecklist[k] = true;
            });
        } else if (nextStage === 'EM_FABRICACAO') {
            newFase = 4;
            updatedChecklist.producao = true;
        } else if (nextStage === 'PACKING_LIST_EMBARQUE') {
            updatedChecklist.producao = true;
            updatedChecklist.embarque = true;
        } else if (nextStage === 'NO_NAVIO') {
            newFase = 5;
            updatedChecklist.producao = true;
            updatedChecklist.embarque = true;
            updatedChecklist.pagamento = true;
            updatedChecklist.fedex = true;
            updatedChecklist.transporte_maritimo = true;
        } else if (nextStage === 'NO_PORTO_DESEMBARACO' || nextStage === 'ENTREPOSTADO_EADI') {
            newFase = 5;
            updatedChecklist.producao = true;
            updatedChecklist.embarque = true;
            updatedChecklist.pagamento = true;
            updatedChecklist.fedex = true;
            updatedChecklist.transporte_maritimo = true;
            updatedChecklist.desembaraco = true;
        }

        await dbRun(`
            UPDATE projects SET
                import_stage = ?,
                import_actual_arrival_date = ?,
                fase = ?,
                checklist = ?,
                faseEntryDate = ?,
                lastUpdate = ?
            WHERE code = ?
        `, [nextStage, actualArrival, newFase, JSON.stringify(updatedChecklist), now, now, code]);

        // Sincronizar ordem em stock_orders se existir
        await dbRun(`
            UPDATE stock_orders SET
                stage = ?,
                actual_arrival_date = ?,
                updated_at = ?
            WHERE project_code = ?
        `, [nextStage, actualArrival, now, code]);

        const logMsg = nextStage === 'DOCA_GALPAO'
            ? `🚢 Carga entregue na Doca Tecfag! O projeto ${code} retornou automaticamente para a Oficina, Setup & SAT (Fase 6).`
            : `🚢 Etapa de Importação avançada para: ${stageLabels[nextStage] || nextStage}.`;

        await recordAuditLog(code, user, logMsg);

        res.json({ success: true, current_stage: nextStage, fase: newFase, message: logMsg });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao avançar etapa de importação: ' + err.message });
    }
});

// POST /api/projects/:code/cancel-import - Cancela/desvincula processo de importação e retorna para Pedido Fechado
app.post('/api/projects/:code/cancel-import', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const { code } = req.params;
    const user = req.user ? req.user.username : 'Sistema';

    try {
        const shortCode = code.replace(/^PRJTEC0+/, 'PRJ');
        const project = await dbGet('SELECT * FROM projects WHERE code = ? OR code = ? OR code LIKE ?', [code, shortCode, `%${shortCode}%`]);
        if (!project) {
            // Se o projeto não existe mais em projects, limpa qualquer ordem órfã vinculada a este código
            await dbRun('DELETE FROM stock_order_items WHERE order_id IN (SELECT id FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number LIKE ?)', [code, shortCode, `%${shortCode}%`]);
            await dbRun('DELETE FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number LIKE ?', [code, shortCode, `%${shortCode}%`]);
            return res.json({ success: true, message: 'Card de importação órfão desvinculado e removido com sucesso.' });
        }

        const now = new Date().toISOString();
        let chk = safeJsonParse(project.checklist, {});
        chk.import_order_deleted = true;
        chk.import_order_unlinked = true;

        await dbRun(`
            UPDATE projects SET
                fase = 2,
                import_stage = NULL,
                checklist = ?,
                lastUpdate = ?
            WHERE code = ?
        `, [JSON.stringify(chk), now, project.code]);

        // 1. Desvincular itens deste projeto na tabela stock_order_items
        await dbRun('UPDATE stock_order_items SET project_code = NULL, client_name = NULL WHERE project_code = ? OR project_code = ?', [code, shortCode]);

        // 2. Verificar ordens vinculadas para limpar cabeçalho ou deletar apenas se for 100% dedicada a este projeto
        const candidateOrders = await dbAll('SELECT id, project_code FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number LIKE ?', [code, shortCode, `%${shortCode}%`]);
        for (const ord of candidateOrders) {
            const remainingItems = await dbAll('SELECT id, project_code FROM stock_order_items WHERE order_id = ?', [ord.id]);
            const hasOtherItems = remainingItems.length > 0;
            if (hasOtherItems) {
                // Se a ordem tem outros itens (de outros projetos ou estoque), JAMAIS deleta a ordem master!
                if (ord.project_code === code || ord.project_code === shortCode) {
                    const otherPrjItem = remainingItems.find(it => it.project_code && it.project_code !== code && it.project_code !== shortCode);
                    if (otherPrjItem) {
                        const otherClient = await dbGet('SELECT client FROM projects WHERE code = ?', [otherPrjItem.project_code]);
                        await dbRun('UPDATE stock_orders SET project_code = ?, client_name = ? WHERE id = ?', [otherPrjItem.project_code, otherClient ? otherClient.client : null, ord.id]);
                    } else {
                        await dbRun('UPDATE stock_orders SET project_code = NULL, client_name = NULL WHERE id = ?', [ord.id]);
                    }
                }
            } else {
                // Sem nenhum item restante, exclui a ordem órfã
                await dbRun('DELETE FROM stock_order_items WHERE order_id = ?', [ord.id]);
                await dbRun('DELETE FROM stock_orders WHERE id = ?', [ord.id]);
            }
        }

        await recordAuditLog(project.code, user, `Processo de importação desvinculado por ${user}. Projeto retornado para Pedido Fechado (Fase 2).`);

        res.json({ success: true, message: 'Importação desvinculada. Projeto retornado para Pedido Fechado.' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao cancelar importação: ' + err.message });
    }
});

// DELETE /api/projects/:code/invoice - Exclui/desvincula Proforma/Commercial Invoice anexada por engano
app.delete('/api/projects/:code/invoice', authenticateToken, async (req, res) => {
    const { code } = req.params;
    const user = req.user ? (req.user.name || req.user.username) : 'Sistema';

    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }

        // Restrição de vendedor (se aplicável)
        if (req.user && req.user.role === 'VENDEDOR') {
            const projectSales = (project.consultant || '').toLowerCase().trim();
            const userName = (req.user.name || '').toLowerCase().trim();
            const userLogin = (req.user.username || '').toLowerCase().trim();
            if (projectSales && projectSales !== userName && projectSales !== userLogin) {
                return res.status(403).json({ error: 'Acesso negado: Você só pode modificar projetos sob sua responsabilidade.' });
            }
        }

        // 1. Remover arquivos físicos e registros de anexo da Proforma/Invoice
        const invoiceAttachments = await dbAll(
            `SELECT * FROM attachments 
             WHERE projectCode = ? 
               AND (phase = 'proforma' OR phase = 'invoice' 
                    OR LOWER(fileName) LIKE '%invoice%' OR LOWER(fileName) LIKE '%proforma%')`,
            [code]
        );

        for (const att of invoiceAttachments) {
            if (att.filePath) {
                const fullPath = path.join(__dirname, att.filePath);
                try {
                    if (fs.existsSync(fullPath)) {
                        fs.unlinkSync(fullPath);
                    }
                } catch (fsErr) {
                    console.warn(`[DELETE INVOICE] Falha ao deletar arquivo físico ${fullPath}:`, fsErr.message);
                }
            }
            await dbRun('DELETE FROM attachments WHERE id = ?', [att.id]);
        }

        // 2. Atualizar checklist removendo proforma
        let chk = safeJsonParse(project.checklist, {});
        chk.proforma = false;
        delete chk.proforma_user;
        delete chk.proforma_date;
        chk.import_order_deleted = true;

        // 3. Limpar campos de importação / invoice no card do projeto
        const now = new Date().toISOString();
        const updatedFields = {
            import_supplier: null,
            import_invoice_number: null,
            import_invoice_date: null,
            import_total_fob_value: 0,
            import_currency: 'USD',
            import_items: '[]',
            checklist: JSON.stringify(chk),
            lastUpdate: now
        };

        // 4. Calcular nova fase canônica sem a proforma/invoice
        const projectForPhaseCalc = {
            ...project,
            ...updatedFields,
            checklist: chk,
            has_import_order: 0,
            import_order_id: null,
            import_po_number: null,
            import_stage: null
        };
        const canonicalFase = computeCanonicalProjectPhase(projectForPhaseCalc);
        updatedFields.fase = canonicalFase;
        if (canonicalFase <= 2) {
            updatedFields.import_stage = null;
        }

        const { sql, params } = buildDynamicUpdate('projects', updatedFields, 'code = ?', [code]);
        await dbRun(sql, params);

        // 5. Tratar ordens vinculadas em stock_orders (se houver e não tiver desembaraço concluído)
        const linkedOrders = await dbAll('SELECT id FROM stock_orders WHERE project_code = ?', [code]);
        for (const ord of linkedOrders) {
            const clearanceItems = await dbAll(
                'SELECT ci.id FROM stock_eadi_clearance_items ci JOIN stock_order_items oi ON ci.order_item_id = oi.id WHERE oi.order_id = ?',
                [ord.id]
            );
            if (!clearanceItems || clearanceItems.length === 0) {
                await dbRun('DELETE FROM stock_order_items WHERE order_id = ?', [ord.id]);
                await dbRun('DELETE FROM stock_orders WHERE id = ?', [ord.id]);
            } else {
                await dbRun('UPDATE stock_orders SET project_code = NULL WHERE id = ?', [ord.id]);
            }
        }

        // 6. Registrar no log de auditoria
        const logMsg = `Proforma/Commercial Invoice excluída/desvinculada por ${user}. Checklist e dados da fatura resetados. Projeto recalculado para Fase ${canonicalFase}.`;
        await recordAuditLog(code, user, logMsg);

        const refreshedProject = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);

        res.json({
            success: true,
            message: 'Proforma / Commercial Invoice excluída e desvinculada com sucesso!',
            fase: canonicalFase,
            project: refreshedProject
        });
    } catch (err) {
        console.error('[DELETE INVOICE ERROR]', err);
        res.status(500).json({ error: 'Erro ao excluir invoice do projeto: ' + err.message });
    }
});

// GET /api/projects/:code/import-orders - Retorna todas as ordens de fornecedores vinculadas a este projeto
app.get('/api/projects/:code/import-orders', authenticateToken, async (req, res) => {
    const { code } = req.params;
    try {
        const shortCode = code.replace(/^PRJTEC0+/, 'PRJ');
        const orders = await dbAll(
            'SELECT * FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number = ? OR po_number LIKE ? ORDER BY id ASC',
            [code, shortCode, `PO-${shortCode}`, `PO-${shortCode}-%`]
        );
        for (const ord of orders) {
            const items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ? ORDER BY id ASC', [ord.id]);
            ord.items = items || [];
            const nfes = await dbAll('SELECT * FROM stock_order_nfes WHERE order_id = ? ORDER BY id ASC', [ord.id]);
            ord.nfes = nfes || [];
        }
        res.json({ success: true, orders: orders || [] });
    } catch (err) {
        console.error('[GET PROJECT IMPORT ORDERS ERROR]', err);
        res.status(500).json({ error: 'Erro ao listar ordens do projeto: ' + err.message });
    }
});

/**
 * Converte com segurança strings monetárias em formatos internacional, brasileiro ou chinês para Number.
 * Ex: "40.650,00" -> 40650; "40,650.00" -> 40650; "US$ 114.55" -> 114.55; 500 -> 500
 */
function parseInvoiceNumber(str) {
    if (typeof str === 'number') return isNaN(str) ? 0 : str;
    if (!str || typeof str !== 'string') return 0;
    let s = str.trim().replace(/^[^\d]+/, '').replace(/[^\d.,]+$/, '').trim();
    if (!s) return 0;
    if (s.includes('.') && s.includes(',')) {
        if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
            // Formato europeu/brasileiro: 40.650,00 (ponto milhar, vírgula decimal)
            s = s.replace(/\./g, '').replace(',', '.');
        } else {
            // Formato americano/internacional: 40,650.00 (vírgula milhar, ponto decimal)
            s = s.replace(/,/g, '');
        }
    } else if (s.includes(',')) {
        const parts = s.split(',');
        if (parts.length === 2 && parts[1].length <= 2) {
            s = s.replace(',', '.');
        } else {
            s = s.replace(/,/g, '');
        }
    } else if (s.includes('.')) {
        const parts = s.split('.');
        if (parts.length > 2) {
            s = parts.slice(0, -1).join('') + '.' + parts[parts.length - 1];
        }
    }
    const val = parseFloat(s);
    return isNaN(val) ? 0 : val;
}

/**
 * Função utilitária para extração multimodal com Gemini IA / OCR de faturas e proformas.
 */
async function extractInvoiceDataFromFile(filePath, originalName = 'invoice.pdf', fileMime = 'application/pdf') {
    let extractedText = '';
    const suppliers = await dbAll('SELECT id, name, currency, payment_terms_type FROM stock_suppliers');
    const supplierNames = (suppliers || []).map(s => s.name).join(', ');

    const lowerName = (originalName || '').toLowerCase();
    const isPdf = (fileMime && fileMime.includes('pdf')) || lowerName.endsWith('.pdf');
    if (isPdf && fs.existsSync(filePath)) {
        try {
            const dataBuffer = fs.readFileSync(filePath);
            const pdfData = await pdfParse(dataBuffer);
            extractedText = pdfData.text || '';
        } catch (pdfErr) {
            console.warn('[INVOICE OCR] Aviso ao extrair texto bruto com pdf-parse:', pdfErr.message);
        }
    }

    let inlinePart = null;
    try {
        if (fs.existsSync(filePath)) {
            const fileBuffer = fs.readFileSync(filePath);
            let mime = fileMime || 'application/pdf';
            if (lowerName.endsWith('.pdf') || (fileMime && fileMime.includes('pdf'))) {
                mime = 'application/pdf';
            } else if (lowerName.endsWith('.png')) {
                mime = 'image/png';
            } else if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
                mime = 'image/jpeg';
            } else if (lowerName.endsWith('.webp')) {
                mime = 'image/webp';
            }

            if (mime === 'application/pdf' || mime.startsWith('image/')) {
                inlinePart = {
                    inlineData: {
                        mimeType: mime,
                        data: fileBuffer.toString('base64')
                    }
                };
            }
        }
    } catch (bufErr) {
        console.warn('[INVOICE OCR] Falha ao codificar buffer para inlineData:', bufErr.message);
    }

    let aiResult = null;
    const apiKey = process.env.GEMINI_API_KEY;

    if (apiKey && apiKey.trim() !== '') {
        try {
            const prompt = `
Você é o Especialista Sênior em Comércio Exterior e Supply Chain da Tecfag.
Sua missão é extrair com precisão cirúrgica de 100% todos os dados da Proforma Invoice / Commercial Invoice anexada.

Lista de Fornecedores Cadastrados no Sistema da Tecfag:
${supplierNames}

Texto Bruto Extraído (Referência Auxiliar):
"""
${extractedText.substring(0, 40000)}
"""

=======================================================
REGRAS OBRIGATÓRIAS E INEGOCIÁVEIS DE EXTRAÇÃO:
=======================================================

1. SEQUÊNCIA VISUAL ESTRITA E IMUTÁVEL (MÁXIMA PRIORIDADE):
   - Os itens no array "items" DEVEM seguir RIGOROSAMENTE A MESMA SEQUÊNCIA FÍSICA E NUMÉRICA em que aparecem na fatura original, linha por linha, de cima para baixo.
   - É ESTRITAMENTE PROIBIDO reordenar itens, mesclar linhas ou pular equipamentos/acessórios.

2. QUANTIDADES E VALORES LINHA A LINHA:
   - Para CADA item, extraia a quantidade ("qty_ordered") e o preço unitário FOB ("unit_price_fob").
   - O campo "total_price_fob" deve ser: qty_ordered * unit_price_fob.

3. MODELO / SKU PRECISO:
   - Extraia o código do modelo industrial da máquina no campo "sku" (Exemplos comuns: FR-770, BSF-5640, BZH-120, ARLB160A, ATB1000, FL2000A, BF650, EW220, MT-50, etc.).
   - Mantenha a descrição técnica completa no campo "description".

4. CONFERÊNCIA MATEMÁTICA DO TOTAL:
   - Calcule a soma de todos os "total_price_fob". Essa soma DEVE bater com o valor total da fatura ("total_fob_value").

5. CLASSIFICAÇÃO FISCAL (NCM / HS CODE):
   - Se a fatura indicar o código NCM ou HS Code (normalmente iniciando com 84, 85, etc.), extraia no campo "ncm".

Estrutura JSON obrigatória:
{
  "supplier_name": "Nome da fábrica fornecedora",
  "invoice_number": "Número da Invoice / Proforma",
  "invoice_date": "YYYY-MM-DD",
  "currency": "USD, EUR ou RMB",
  "total_fob_value": 0.0,
  "payment_terms_desc": "Condição de pagamento",
  "items": [
    {
      "item_no": 1,
      "sku": "MODELO",
      "description": "Descrição do equipamento",
      "ncm": "8422.30.29",
      "qty_ordered": 1,
      "unit_price_fob": 0.0,
      "total_price_fob": 0.0
    }
  ]
}

Responda APENAS o JSON puro. Não utilize blocos markdown (\`\`\`json).
`;

            const contentsParts = [];
            if (inlinePart) contentsParts.push(inlinePart);
            contentsParts.push({ text: prompt });

            const candidateModels = [
                process.env.GEMINI_MODEL || 'gemini-1.5-flash',
                'gemini-flash-latest',
                'gemini-2.0-flash'
            ];

            for (const modelName of candidateModels) {
                try {
                    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
                    const payload = {
                        contents: [{ parts: contentsParts }],
                        generationConfig: { responseMimeType: "application/json" }
                    };

                    const aiRes = await fetch(geminiUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload)
                    });

                    if (aiRes.ok) {
                        const aiData = await aiRes.json();
                        if (aiData.candidates && aiData.candidates[0] && aiData.candidates[0].content && aiData.candidates[0].content.parts[0]) {
                            const rawText = aiData.candidates[0].content.parts[0].text;
                            aiResult = cleanAndParseJSON(rawText);
                            if (aiResult && aiResult.items && aiResult.items.length > 0) {
                                break;
                            }
                        }
                    }
                } catch (mErr) {
                    console.warn(`[SUPPLY CHAIN OCR] Erro ao tentar modelo ${modelName}:`, mErr.message);
                }
            }
        } catch (geminiErr) {
            console.warn('[SUPPLY CHAIN OCR] Falha ao processar com Gemini:', geminiErr.message);
        }
    }

    if (!aiResult || !aiResult.items || aiResult.items.length === 0) {
        aiResult = parseInvoiceTextHeuristically(extractedText, suppliers);
    }

    if (aiResult && Array.isArray(aiResult.items)) {
        const hasValidSeq = aiResult.items.every(it => it.item_no !== undefined && !isNaN(parseInt(it.item_no)));
        if (hasValidSeq) {
            aiResult.items.sort((a, b) => parseInt(a.item_no) - parseInt(b.item_no));
        }
    }

    let matchedSupplier = null;
    if (aiResult && aiResult.supplier_name) {
        matchedSupplier = (suppliers || []).find(s => {
            const sLower = (s.name || '').toLowerCase();
            const aiLower = aiResult.supplier_name.toLowerCase();
            if (sLower.includes(aiLower) || aiLower.includes(sLower)) return true;
            if (s.aliases) {
                const aliasTokens = String(s.aliases).split('|').map(a => a.trim().toLowerCase()).filter(a => a.length >= 3);
                if (aliasTokens.some(al => aiLower === al || (al.length >= 5 && aiLower.includes(al)))) return true;
            }
            return false;
        });
    }

    if (matchedSupplier && aiResult) {
        aiResult.supplier_id = matchedSupplier.id;
        aiResult.supplier_name = matchedSupplier.name;
        aiResult.payment_terms_type = matchedSupplier.payment_terms_type;
        aiResult.project_payment_terms_type = matchedSupplier.project_payment_terms_type || null;
    }

    // Blindagem de Total FOB e normalização monetária estrita dos itens extraídos
    if (aiResult) {
        if (Array.isArray(aiResult.items)) {
            aiResult.items = aiResult.items.map(it => {
                const qty = parseFloat(it.qty_ordered) || 1;
                const itUnit = parseInvoiceNumber(it.unit_price_fob);
                const itTotal = parseInvoiceNumber(it.total_price_fob);
                const finalUnit = itUnit > 0 ? itUnit : (itTotal > 0 ? Math.round((itTotal / qty) * 100) / 100 : 0);
                const finalTotal = itTotal > 0 ? itTotal : Math.round((finalUnit * qty) * 100) / 100;
                return {
                    ...it,
                    qty_ordered: qty,
                    unit_price_fob: finalUnit,
                    total_price_fob: finalTotal
                };
            });
        }
        let currentFob = parseInvoiceNumber(aiResult.total_fob_value);
        if (currentFob <= 0 && Array.isArray(aiResult.items) && aiResult.items.length > 0) {
            currentFob = aiResult.items.reduce((acc, it) => acc + (parseFloat(it.total_price_fob) || 0), 0);
        }
        aiResult.total_fob_value = Math.round(currentFob * 100) / 100;
    }

    return aiResult;
}

/**
 * Extrai parcelas estruturadas a partir do texto da condição cambial da fatura (ex: "25%T/T IN ADVANCE AND 50% AGAINST BL 25% IN 90 DAYS AFTER B/L")
 * Retorna null se a soma dos percentuais não fechar 100%.
 */
function parseInstallmentsFromPaymentTerms(termsDesc, totalFob, currency = 'USD', invoiceDateStr = null, blDateStr = null) {
    if (!termsDesc || typeof termsDesc !== 'string' || !(totalFob > 0)) return null;

    const regex = /(\d+(?:\.\d+)?)\s*%/g;
    const matches = [];
    let m;
    while ((m = regex.exec(termsDesc)) !== null) {
        const pct = parseFloat(m[1]);
        if (pct > 0 && pct <= 100) {
            matches.push({ pct, index: m.index });
        }
    }

    if (matches.length === 0 || matches.length > 5) return null;
    const sumPct = matches.reduce((s, x) => s + x.pct, 0);
    if (Math.abs(sumPct - 100) > 0.5) return null;

    const invDate = invoiceDateStr || new Date().toISOString().split('T')[0];
    const addDaysUtc = (dateStr, days) => {
        let d = new Date((dateStr || invDate) + 'T12:00:00Z');
        if (isNaN(d.getTime())) d = new Date();
        d.setUTCDate(d.getUTCDate() + days);
        return d.toISOString().split('T')[0];
    };
    const blBase = blDateStr || addDaysUtc(invDate, 30);

    let runningSum = 0;
    return matches.map((item, idx) => {
        const nextIdx = idx < matches.length - 1 ? matches[idx + 1].index : termsDesc.length;
        const prevStart = idx === 0 ? 0 : matches[idx].index;
        const clause = termsDesc.slice(prevStart, nextIdx);

        let desc = `${item.pct}% Pagamento Conforme Invoice`;
        let due = blBase;

        const daysAfterMatch = clause.match(/(\d+)\s*(?:days?|dias?|d\b)\s*(?:after|from|ap[oó]s)?\s*(?:b\/?l|bill\s*of\s*lading|ship|embarque|on\s*board|date|delivery)?/i);
        if (daysAfterMatch && parseInt(daysAfterMatch[1], 10) > 0) {
            const days = parseInt(daysAfterMatch[1], 10);
            desc = `${item.pct}% Saldo - ${days} dias após data do B/L`;
            due = addDaysUtc(blBase, days);
        } else if (/against\s*(?:copy\s*of\s*)?(?:b\/?l|bill\s*of\s*lading)|copy\s*of\s*b\/?l|bill\s*of\s*lading|before\s*(?:shipment|delivery)|prior\s*to\s*shipment|telex|\bb\/?l\b|contra\s*(?:c[oó]pia\s*do\s*)?b\/?l|embarque/i.test(clause)) {
            desc = `${item.pct}% Saldo contra cópia do B/L`;
            due = blBase;
        } else if (/advance|deposit|down\s*payment|proforma|sinal|entrada|sign|order|\bpi\b/i.test(clause) || (idx === 0 && matches.length > 1)) {
            desc = `${item.pct}% Sinal na Proforma / Início Fabricação`;
            due = invDate;
        }

        const amt = (idx === matches.length - 1)
            ? Math.round((totalFob - runningSum) * 100) / 100
            : Math.round(totalFob * (item.pct / 100) * 100) / 100;
        runningSum += amt;

        return {
            installment_number: idx + 1,
            description: desc,
            percentage: item.pct,
            amount_currency: amt,
            currency: currency || 'USD',
            due_date: due,
            status: 'PENDING'
        };
    });
}

/**
 * Sincroniza com segurança as parcelas pendentes de câmbio após leitura de Proforma Invoice pela IA.
 * NUNCA altera ou remove parcelas já pagas (PAID) ou com comprovante SWIFT anexado.
 */
async function syncOrderPaymentsAfterInvoiceExtraction(orderId, totalFob, paymentTermsDesc) {
    if (!orderId || !(totalFob > 0)) return;
    const order = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderId]);
    if (!order) return;

    const currency = order.currency || 'USD';
    const existingPayments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [orderId]);
    const hasPaidOrSwift = existingPayments.some(p => p.status === 'PAID' || !!p.swift_file_path);
    const now = new Date().toISOString();

    if (hasPaidOrSwift) {
        let paidTotal = 0;
        let pendingPctSum = 0;
        for (const p of existingPayments) {
            if (p.status === 'PAID' || p.swift_file_path) {
                paidTotal += (parseFloat(p.amount_currency) || 0);
            } else {
                pendingPctSum += (parseFloat(p.percentage) || 0);
            }
        }
        const remainingFob = Math.max(0, totalFob - paidTotal);
        for (const p of existingPayments) {
            if (p.status !== 'PAID' && !p.swift_file_path) {
                const newAmt = pendingPctSum > 0
                    ? Math.round((remainingFob * ((parseFloat(p.percentage) || 0) / pendingPctSum)) * 100) / 100
                    : Math.round((totalFob * ((parseFloat(p.percentage) || 100) / 100)) * 100) / 100;
                await dbRun('UPDATE stock_order_payments SET amount_currency = ?, currency = ? WHERE id = ?', [newAmt, currency, p.id]);
            }
        }
        return;
    }

    const parsedFromTerms = parseInstallmentsFromPaymentTerms(
        paymentTermsDesc || order.payment_terms_desc,
        totalFob,
        currency,
        order.invoice_date,
        order.bl_date || order.etd_date
    );

    if (parsedFromTerms && parsedFromTerms.length > 0) {
        await dbRun('DELETE FROM stock_order_payments WHERE order_id = ?', [orderId]);
        for (const inst of parsedFromTerms) {
            await dbRun(`
                INSERT INTO stock_order_payments (
                    order_id, installment_number, description, percentage, amount_currency, currency, due_date, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
            `, [orderId, inst.installment_number, inst.description, inst.percentage, inst.amount_currency, currency, inst.due_date, now]);
        }
        if (parsedFromTerms.length > 1) {
            const is25_25_30_20 = parsedFromTerms.length === 4 &&
                parsedFromTerms[0].percentage === 25 &&
                parsedFromTerms[1].percentage === 25 &&
                parsedFromTerms[2].percentage === 30 &&
                parsedFromTerms[3].percentage === 20;
            await dbRun('UPDATE stock_orders SET payment_terms_type = ? WHERE id = ?', [
                is25_25_30_20 ? '25_25_30_20_BL' : 'CUSTOM',
                orderId
            ]);
        }
        return;
    }

    if (existingPayments.length > 0) {
        let running = 0;
        for (let i = 0; i < existingPayments.length; i++) {
            const p = existingPayments[i];
            const pct = parseFloat(p.percentage) || 0;
            const newAmt = (i === existingPayments.length - 1 && pct > 0)
                ? Math.round((totalFob - running) * 100) / 100
                : Math.round(totalFob * (pct / 100) * 100) / 100;
            running += newAmt;
            await dbRun('UPDATE stock_order_payments SET amount_currency = ?, currency = ? WHERE id = ?', [newAmt, currency, p.id]);
        }
    } else {
        await refreshOrderPaymentDates(orderId);
    }
}

/**
 * Aplica os dados extraídos de uma fatura sobre a ordem de importação stock_orders e sincroniza itens.
 */
async function applyExtractedInvoiceToOrder(orderId, aiResult, user = 'Sistema') {
    if (!orderId || !aiResult) return null;
    const order = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderId]);
    if (!order) return null;

    const now = new Date().toISOString();
    const updates = [];
    const params = [];

    let resolvedSupp = null;
    const supplierName = (aiResult.supplier_name || '').trim();
    if (supplierName) {
        try {
            resolvedSupp = await findMatchingStockSupplier(supplierName);
            if (!resolvedSupp) {
                const resSupp = await dbRun('INSERT INTO stock_suppliers (name, currency, created_at) VALUES (?, ?, ?)', [supplierName, aiResult.currency || 'USD', now]);
                aiResult.supplier_id = resSupp.lastID;
            } else {
                aiResult.supplier_id = resolvedSupp.id;
            }
        } catch (sErr) {}

        updates.push('supplier_name = ?');
        params.push(resolvedSupp ? resolvedSupp.name : supplierName);
    } else if (order.supplier_id) {
        resolvedSupp = await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [order.supplier_id]);
    }

    if (aiResult.supplier_id) {
        updates.push('supplier_id = ?');
        params.push(aiResult.supplier_id);
    }

    const invoiceNum = (aiResult.invoice_number || '').trim();
    if (invoiceNum) {
        updates.push('invoice_number = ?');
        params.push(invoiceNum);
    }

    if (aiResult.invoice_date) {
        updates.push('invoice_date = ?');
        params.push(aiResult.invoice_date);
    }

    if (aiResult.currency && ['USD', 'EUR', 'CNY', 'RMB'].includes(aiResult.currency.toUpperCase())) {
        updates.push('currency = ?');
        params.push(aiResult.currency.toUpperCase());
    }

    const totalFob = parseFloat(aiResult.total_fob_value) || 0;
    if (totalFob > 0) {
        updates.push('total_fob_value = ?');
        params.push(totalFob);
    }

    // Se a ordem for de PROJETO e o fornecedor possuir acordo oficial de projetos (ex: Brother 25/25/30/20),
    // respeitar a condição oficial do acordo de projetos em vez de rodapé legado da Proforma
    const enforceSupplierProjectTerms = Boolean(order.project_code && resolvedSupp && resolvedSupp.project_payment_terms_type);
    if (enforceSupplierProjectTerms) {
        const officialType = resolvedSupp.project_payment_terms_type;
        const officialDesc = resolvedSupp.project_payment_terms_desc || getPaymentTermsDefaultDesc(officialType);
        updates.push('payment_terms_type = ?');
        params.push(officialType);
        updates.push('payment_terms_desc = ?');
        params.push(officialDesc);
        aiResult.payment_terms_desc = officialDesc;
    } else if (aiResult.payment_terms_desc) {
        updates.push('payment_terms_desc = ?');
        params.push(aiResult.payment_terms_desc);
    }

    updates.push('updated_at = ?');
    params.push(now);

    params.push(order.id);
    if (updates.length > 1) {
        await dbRun(`UPDATE stock_orders SET ${updates.join(', ')} WHERE id = ?`, params);
    }

    // Sincronizar itens na tabela stock_order_items
    if (Array.isArray(aiResult.items) && aiResult.items.length > 0) {
        const project = order.project_code ? await dbGet('SELECT * FROM projects WHERE code = ? OR code = ?', [order.project_code, order.project_code.replace(/^PRJTEC0+/, 'PRJ')]) : null;
        await syncStockOrderItems(order.id, aiResult.items, project);
    }

    // Sincronizar parcelas pendentes de câmbio com o novo FOB e condição cambial (preservando parcelas pagas/SWIFT)
    if (totalFob > 0) {
        try {
            await syncOrderPaymentsAfterInvoiceExtraction(order.id, totalFob, aiResult.payment_terms_desc);
        } catch (payErr) {
            console.warn('[SYNC PAYMENTS AFTER INVOICE AI]', payErr.message);
        }
    }

    // Se a ordem estiver vinculada a um projeto, sincronizar também a tabela projects
    if (order.project_code) {
        const prjCode = order.project_code;
        const pUpdates = ['lastUpdate = ?'];
        const pParams = [now];

        // Só atualiza os campos de resumo do projeto se esta for a única ordem daquele projeto
        // garantindo que não sobrescreva nem contamine dados de outros fornecedores/cards
        const otherOrders = await dbAll('SELECT id FROM stock_orders WHERE (project_code = ? OR project_code = ?) AND id != ?', [prjCode, prjCode.replace(/^PRJTEC0+/, 'PRJ'), order.id]);
        if (!otherOrders || otherOrders.length === 0) {
            if (supplierName) {
                pUpdates.push('import_supplier = ?');
                pParams.push(supplierName);
            }
            if (invoiceNum) {
                pUpdates.push('import_invoice_number = ?');
                pParams.push(invoiceNum);
            }
            if (aiResult.invoice_date) {
                pUpdates.push('import_invoice_date = ?');
                pParams.push(aiResult.invoice_date);
            }
            if (totalFob > 0) {
                pUpdates.push('import_total_fob_value = ?');
                pParams.push(totalFob);
            }
            if (Array.isArray(aiResult.items) && aiResult.items.length > 0) {
                pUpdates.push('import_items = ?');
                pParams.push(JSON.stringify(aiResult.items));
            }
        }
        pParams.push(prjCode);
        await dbRun(`UPDATE projects SET ${pUpdates.join(', ')} WHERE code = ?`, pParams);
    }

    await recordAuditLog(order.project_code || `ORD-${order.id}`, user, `IA extraiu dados da invoice: Fornecedor ${supplierName || 'N/A'}, Fatura ${invoiceNum || 'N/A'}, ${(aiResult.items || []).length} itens.`);

    return await dbGet('SELECT * FROM stock_orders WHERE id = ?', [order.id]);
}

// POST /api/supply-chain/orders/:id/attach-invoice - Anexa ou atualiza a Proforma Invoice de uma ordem
app.post('/api/supply-chain/orders/:id/attach-invoice', authenticateToken, restrictToSupplyChain, upload.single('invoice_file'), async (req, res) => {
    const { id } = req.params;
    const user = req.user ? req.user.username : 'Sistema';
    try {
        const order = await resolveOrMaterializeStockOrder(id, user);
        if (!order) return res.status(404).json({ error: 'Ordem não encontrada.' });

        if (!req.file) {
            return res.status(400).json({ error: 'Nenhum arquivo enviado.' });
        }

        const invoiceFilePath = 'uploads/' + req.file.filename;
        const now = new Date().toISOString();

        await dbRun('UPDATE stock_orders SET invoice_file_path = ?, updated_at = ? WHERE id = ?', [invoiceFilePath, now, order.id]);

        if (order.project_code) {
            await dbRun(`
                INSERT INTO attachments (projectCode, phase, fileName, fileType, filePath, dateAdded)
                VALUES (?, 'proforma', ?, ?, ?, ?)
            `, [order.project_code, `[${order.po_number}] ${req.file.originalname}`, req.file.mimetype, invoiceFilePath, now]);

            const p = await dbGet('SELECT checklist FROM projects WHERE code = ?', [order.project_code]);
            if (p) {
                let chk = {};
                try { chk = JSON.parse(p.checklist || '{}'); } catch(e) {}
                chk.proforma = true;
                await dbRun('UPDATE projects SET checklist = ?, lastUpdate = ? WHERE code = ?', [JSON.stringify(chk), now, order.project_code]);
            }

            await recordAuditLog(order.project_code, user, `Proforma Invoice anexada para a ordem ${order.po_number}: ${req.file.originalname}`);
        }

        // Extração automática via IA dos dados da Proforma Invoice (Fornecedor, Número da Invoice, FOB e Itens)
        let aiResult = null;
        try {
            const fullPath = req.file.path || path.join(__dirname, invoiceFilePath);
            aiResult = await extractInvoiceDataFromFile(fullPath, req.file.originalname, req.file.mimetype);
            if (aiResult) {
                await applyExtractedInvoiceToOrder(order.id, aiResult, user);
            }
        } catch (aiErr) {
            console.warn('[ATTACH INVOICE] Aviso: Falha na extração automática de IA:', aiErr.message);
        }

        const updatedOrder = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [order.id]);
        if (updatedOrder) {
            updatedOrder.items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ? ORDER BY id ASC', [order.id]);
            updatedOrder.payments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [order.id]);
        }

        res.json({
            success: true,
            order_id: order.id,
            invoice_file_path: invoiceFilePath,
            extracted: aiResult,
            order: updatedOrder,
            message: aiResult && aiResult.supplier_name
                ? `Proforma Invoice anexada e dados extraídos com sucesso! Fabricante: ${aiResult.supplier_name} | Fatura: ${aiResult.invoice_number || 'S/N'} | ${(aiResult.items || []).length} itens carregados.`
                : 'Proforma Invoice anexada com sucesso!'
        });
    } catch (err) {
        console.error('[ATTACH INVOICE ERROR]', err);
        res.status(500).json({ error: 'Erro ao anexar fatura: ' + err.message });
    }
});

// POST /api/supply-chain/orders/:id/extract-invoice-ai - Reexecuta ou executa a extração IA na fatura já anexada
app.post('/api/supply-chain/orders/:id/extract-invoice-ai', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const { id } = req.params;
    const user = req.user ? req.user.username : 'Sistema';
    try {
        const order = await resolveOrMaterializeStockOrder(id, user);
        if (!order) return res.status(404).json({ error: 'Ordem não encontrada.' });

        if (!order.invoice_file_path) {
            return res.status(400).json({ error: 'Nenhum arquivo de Proforma Invoice anexado a esta ordem para ser analisado.' });
        }

        const relativePath = order.invoice_file_path.replace(/^\//, '');
        let fullPath = path.isAbsolute(relativePath) ? relativePath : path.join(__dirname, relativePath);
        if (!fs.existsSync(fullPath)) {
            fullPath = path.join(UPLOADS_DIR, path.basename(relativePath));
        }
        if (!fs.existsSync(fullPath)) {
            fullPath = path.join(DB_DIR, relativePath);
        }

        if (!fs.existsSync(fullPath)) {
            return res.status(404).json({ error: 'Arquivo da fatura não foi encontrado no servidor.' });
        }

        const fileName = path.basename(fullPath);
        const aiResult = await extractInvoiceDataFromFile(fullPath, fileName, 'application/pdf');

        if (aiResult) {
            await applyExtractedInvoiceToOrder(order.id, aiResult, user);
        }

        const refreshed = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [order.id]);
        if (refreshed) {
            refreshed.items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ? ORDER BY id ASC', [order.id]);
            refreshed.payments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [order.id]);
        }

        res.json({
            success: true,
            message: `Dados extraídos com sucesso! Fornecedor: ${aiResult?.supplier_name || 'Detectado'} | Fatura: ${aiResult?.invoice_number || 'S/N'} | ${(aiResult?.items || []).length} itens carregados.`,
            extracted: aiResult,
            order: refreshed
        });
    } catch (err) {
        console.error('[EXTRACT INVOICE AI ERROR]', err);
        res.status(500).json({ error: 'Erro ao extrair dados da invoice com IA: ' + err.message });
    }
});

// POST /api/supply-chain/orders/:id/attach-packing-list - Anexa ou atualiza o Packing List de uma ordem específica
app.post('/api/supply-chain/orders/:id/attach-packing-list', authenticateToken, restrictToSupplyChain, upload.single('packing_list_file'), async (req, res) => {
    const { id } = req.params;
    const user = req.user ? req.user.username : 'Sistema';
    try {
        const order = await resolveOrMaterializeStockOrder(id, user);
        if (!order) return res.status(404).json({ error: 'Ordem não encontrada.' });

        if (!req.file) {
            return res.status(400).json({ error: 'Nenhum arquivo de Packing List enviado.' });
        }

        const packingListFilePath = 'uploads/' + req.file.filename;
        const now = new Date().toISOString();

        await dbRun('UPDATE stock_orders SET packing_list_file_path = ?, updated_at = ? WHERE id = ?', [packingListFilePath, now, order.id]);

        if (order.project_code) {
            await dbRun(`
                INSERT INTO attachments (projectCode, phase, fileName, fileType, filePath, dateAdded)
                VALUES (?, 'packing_list', ?, ?, ?, ?)
            `, [order.project_code, `[${order.po_number}] ${req.file.originalname}`, req.file.mimetype, packingListFilePath, now]);
            await recordAuditLog(order.project_code, user, `Packing List anexado para a ordem ${order.po_number}: ${req.file.originalname}`);
        }

        res.json({ success: true, order_id: order.id, packing_list_file_path: packingListFilePath, message: 'Packing List anexado com sucesso!' });
    } catch (err) {
        console.error('[ATTACH PACKING LIST ERROR]', err);
        res.status(500).json({ error: 'Erro ao anexar Packing List: ' + err.message });
    }
});

// DELETE /api/supply-chain/orders/:id/packing-list - Remove o Packing List anexado exclusivamente desta ordem
app.delete('/api/supply-chain/orders/:id/packing-list', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const { id } = req.params;
    const user = req.user ? req.user.username : 'Sistema';
    try {
        const order = await resolveOrMaterializeStockOrder(id, user);
        if (!order) return res.status(404).json({ error: 'Ordem não encontrada.' });

        const now = new Date().toISOString();
        await dbRun('UPDATE stock_orders SET packing_list_file_path = NULL, updated_at = ? WHERE id = ?', [now, order.id]);

        if (order.project_code) {
            await dbRun(`
                DELETE FROM attachments 
                WHERE (projectCode = ? OR projectCode = ?) 
                  AND (phase = 'packing_list' OR fileName LIKE ?)
            `, [order.project_code, order.project_code.replace(/^PRJTEC0+/, 'PRJ'), `%${order.po_number}%`]);
            await recordAuditLog(order.project_code, user, `Packing List desanexado da ordem ${order.po_number}`);
        }

        res.json({ success: true, message: 'Packing List desanexado com sucesso desta ordem!' });
    } catch (err) {
        console.error('[REMOVE PACKING LIST ERROR]', err);
        res.status(500).json({ error: 'Erro ao desanexar Packing List: ' + err.message });
    }
});

// DELETE /api/supply-chain/orders/:id/invoice - Remove a Proforma Invoice anexada exclusivamente desta ordem
app.delete('/api/supply-chain/orders/:id/invoice', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const { id } = req.params;
    const user = req.user ? req.user.username : 'Sistema';
    try {
        const order = await resolveOrMaterializeStockOrder(id, user);
        if (!order) return res.status(404).json({ error: 'Ordem não encontrada.' });

        if (order.invoice_file_path) {
            const rel = order.invoice_file_path.replace(/^\//, '');
            const fullPath = path.isAbsolute(rel) ? rel : path.join(__dirname, rel);
            try {
                if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
            } catch (fsErr) {
                console.warn('[DELETE INVOICE FILE]', fsErr.message);
            }
        }

        const now = new Date().toISOString();
        await dbRun('UPDATE stock_orders SET invoice_file_path = NULL, updated_at = ? WHERE id = ?', [now, order.id]);

        if (order.project_code) {
            await dbRun(`
                DELETE FROM attachments 
                WHERE (projectCode = ? OR projectCode = ?) 
                  AND (phase = 'proforma' OR phase = 'invoice')
                  AND fileName LIKE ?
            `, [order.project_code, order.project_code.replace(/^PRJTEC0+/, 'PRJ'), `%${order.po_number}%`]);

            const otherWithInv = await dbGet(`SELECT COUNT(*) as count FROM stock_orders WHERE project_code = ? AND id != ? AND invoice_file_path IS NOT NULL`, [order.project_code, order.id]);
            if (!otherWithInv || otherWithInv.count === 0) {
                const p = await dbGet('SELECT checklist FROM projects WHERE code = ?', [order.project_code]);
                if (p) {
                    let chk = {};
                    try { chk = JSON.parse(p.checklist || '{}'); } catch(e) {}
                    chk.proforma = false;
                    await dbRun('UPDATE projects SET checklist = ?, lastUpdate = ? WHERE code = ?', [JSON.stringify(chk), now, order.project_code]);
                }
            }

            await recordAuditLog(order.project_code, user, `Proforma Invoice desanexada da ordem ${order.po_number}`);
        }

        res.json({ success: true, message: 'Proforma Invoice desanexada e excluída com sucesso desta ordem!' });
    } catch (err) {
        console.error('[REMOVE INVOICE ERROR]', err);
        res.status(500).json({ error: 'Erro ao desanexar fatura: ' + err.message });
    }
});


// POST /api/projects/:code/import-orders - Cria uma nova ordem/fornecedor adicional para o projeto (Multi-Fornecedor & Contêiner Misto)
app.post('/api/projects/:code/import-orders', authenticateToken, restrictToSupplyChain, upload.single('invoice_file'), async (req, res) => {
    const { code } = req.params;
    const user = req.user ? req.user.username : 'Sistema';
    
    try {
        const shortCode = code.replace(/^PRJTEC0+/, 'PRJ');
        const project = await dbGet('SELECT * FROM projects WHERE code = ? OR code = ? OR code LIKE ?', [code, shortCode, `%${shortCode}%`]);
        if (!project) return res.status(404).json({ error: 'Projeto não encontrado.' });
        const realProjectCode = project.code;

        const {
            supplier_name,
            invoice_number,
            invoice_date,
            currency,
            total_fob_value,
            transport_mode,
            courier_service,
            tracking_number,
            container_id,
            vessel_name,
            notes,
            items_json
        } = req.body;

        if (!supplier_name || !supplier_name.trim()) {
            return res.status(400).json({ error: 'O nome do fornecedor é obrigatório.' });
        }

        // Determinar o próximo código de PO
        const existingOrders = await dbAll(
            'SELECT po_number FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number = ? OR po_number LIKE ?',
            [realProjectCode, shortCode, `PO-${shortCode}`, `PO-${shortCode}-%`]
        );
        const count = existingOrders.length;
        const basePo = 'PO-' + shortCode;
        let poNumber = count === 0 ? basePo : `${basePo}-${String.fromCharCode(65 + count)}`; // PO-PRJ69-B, PO-PRJ69-C, etc.
        
        // Se já existir esse exato poNumber no banco geral, incrementa sufixo numérico
        const checkExists = await dbGet('SELECT id FROM stock_orders WHERE po_number = ?', [poNumber]);
        if (checkExists) {
            poNumber = `${basePo}-${count + 1}`;
        }

        const now = new Date().toISOString();
        let invoiceFilePath = null;
        if (req.file) {
            invoiceFilePath = 'uploads/' + req.file.filename;
        }

        const isCourier = (transport_mode || 'MARITIMO').toUpperCase() === 'COURIER';
        const fobVal = parseFloat(total_fob_value) || 0;

        const resInsert = await dbRun(`
            INSERT INTO stock_orders (
                po_number, project_code, client_name, supplier_name, invoice_number,
                invoice_date, currency, total_fob_value, stage, transport_mode,
                courier_service, tracking_number, container_id, vessel_name,
                invoice_file_path, notes, is_sub_order, stage_entry_date, created_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PO_EMITIDA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            poNumber, realProjectCode, project.client, supplier_name.trim(), invoice_number || `PI-${poNumber}`,
            invoice_date || now.split('T')[0], currency || 'USD', fobVal,
            isCourier ? 'COURIER' : 'MARITIMO',
            isCourier ? (courier_service || 'FEDEX') : null,
            isCourier ? (tracking_number || null) : null,
            container_id || null, vessel_name || null,
            invoiceFilePath, notes || `Ordem de fornecedor para projeto ${realProjectCode}`,
            count > 0 ? 1 : 0, now, user, now, now
        ]);

        const orderId = resInsert.lastID;

        // Inserir itens da ordem (separando escopo do cliente vs máquinas de prateleira)
        let parsedItems = [];
        try {
            if (items_json) parsedItems = JSON.parse(items_json);
        } catch(e) {}

        if (Array.isArray(parsedItems) && parsedItems.length > 0) {
            for (const it of parsedItems) {
                const qty = parseInt(it.qty) || 1;
                const unitPrice = parseFloat(it.unit_price) || 0;
                const totalItem = qty * unitPrice;
                const isProject = it.is_project_item !== undefined ? (it.is_project_item ? 1 : 0) : 1;
                await dbRun(`
                    INSERT INTO stock_order_items (
                        order_id, sku, description, qty_ordered, qty_shipped, unit_price_fob, total_price_fob, is_project_item, status, created_at
                    ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'ORDERED', ?)
                `, [
                    orderId, (it.sku || 'MAQ-ESPECIAL').trim().toUpperCase(), it.description || '',
                    qty, unitPrice, totalItem, isProject, now
                ]);
            }
        } else {
            // Item padrão baseado no escopo do projeto
            await dbRun(`
                INSERT INTO stock_order_items (
                    order_id, sku, description, qty_ordered, qty_shipped, unit_price_fob, total_price_fob, is_project_item, status, created_at
                ) VALUES (?, ?, ?, 1, 0, ?, ?, 1, 'ORDERED', ?)
            `, [
                orderId, project.sku || 'MAQ-ESPECIAL', `${supplier_name.trim()} - Equipamento para ${project.client}`,
                fobVal, fobVal, now
            ]);
        }

        // Marcar que o projeto tem ordem de importação ativa
        try {
            await dbRun('UPDATE projects SET has_import_order = 1, lastUpdate = ? WHERE code = ?', [now, code]);
        } catch (colErr) {
            console.warn('[POST IMPORT ORDER] Aviso ao atualizar has_import_order no projeto:', colErr.message);
        }
        await recordAuditLog(code, user, `Nova ordem de fornecedor criada: ${poNumber} (${supplier_name.trim()}) no valor de ${currency || 'USD'} ${fobVal.toFixed(2)}.`);

        const createdOrder = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderId]);
        const items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ?', [orderId]);
        createdOrder.items = items || [];

        res.json({ success: true, order: createdOrder, message: `Ordem ${poNumber} criada com sucesso para o fornecedor ${supplier_name.trim()}!` });
    } catch (err) {
        console.error('[POST PROJECT IMPORT ORDER ERROR]', err);
        res.status(500).json({ error: 'Erro ao criar ordem de fornecedor: ' + err.message });
    }
});

// =========================================================================
// MÓDULO COMERCIAL & FISCAL: PROPOSTA COMERCIAL & DANFE (FASE 2)
// =========================================================================

// POST /api/projects/:code/extract-commercial-proposal - Lê e processa Proposta Comercial via Gemini AI
app.post('/api/projects/:code/extract-commercial-proposal', authenticateToken, upload.single('file'), async (req, res) => {
    const { code } = req.params;
    const file = req.file;

    if (!file) {
        return res.status(400).json({ error: 'Nenhum arquivo de proposta comercial enviado.' });
    }

    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }

        const relativePath = 'uploads/' + file.filename;

        // Remover anexo antigo de proposta comercial se já existia
        const oldAttach = await dbGet("SELECT * FROM attachments WHERE projectCode = ? AND phase = 'proposta_comercial'", [code]);
        if (oldAttach) {
            const oldFullPath = path.join(__dirname, oldAttach.filePath);
            if (fs.existsSync(oldFullPath)) {
                try { fs.unlinkSync(oldFullPath); } catch(e){}
            }
            await dbRun('DELETE FROM attachments WHERE id = ?', [oldAttach.id]);
        }

        // Salvar novo anexo
        await dbRun(`INSERT INTO attachments (
            projectCode, phase, fileName, fileType, filePath, dateAdded
        ) VALUES (?, 'proposta_comercial', ?, ?, ?, ?)`, [
            code, file.originalname, file.mimetype, relativePath, new Date().toISOString()
        ]);

        // Extração de texto bruto
        let extractedText = '';
        const fileMime = file.mimetype || '';
        if (fileMime.includes('pdf') || file.originalname.toLowerCase().endsWith('.pdf')) {
            try {
                const dataBuffer = fs.readFileSync(file.path);
                const pdfData = await pdfParse(dataBuffer);
                extractedText = pdfData.text || '';
            } catch (pdfErr) {
                console.warn('[PROPOSTA OCR] Falha ao extrair texto com pdf-parse:', pdfErr.message);
            }
        }

        // Preparar multimodal
        let inlinePart = null;
        try {
            const fileBuffer = fs.readFileSync(file.path);
            let mime = fileMime;
            const lowerName = file.originalname.toLowerCase();
            if (lowerName.endsWith('.pdf') || fileMime.includes('pdf')) {
                mime = 'application/pdf';
            } else if (lowerName.endsWith('.png')) {
                mime = 'image/png';
            } else if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
                mime = 'image/jpeg';
            }
            if (mime === 'application/pdf' || mime.startsWith('image/')) {
                inlinePart = {
                    inlineData: {
                        mimeType: mime,
                        data: fileBuffer.toString('base64')
                    }
                };
            }
        } catch (bufErr) {
            console.warn('[PROPOSTA OCR] Falha ao preparar inlineData:', bufErr.message);
        }

        let proposalData = null;
        const apiKey = process.env.GEMINI_API_KEY;

        if (apiKey && apiKey.trim() !== '') {
            try {
                const prompt = `
Você é o Especialista Comercial e de Engenharia de Aplicação da Tecfag.
Sua missão é extrair com total precisão todos os dados, equipamentos, acessórios, opcionais técnicos e condições comerciais da PROPOSTA COMERCIAL anexada emitida pela Tecfag ou pelo cliente.

Texto Bruto Extraído:
"""
${extractedText.substring(0, 45000)}
"""

Cliente do Projeto: ${project.client || ''}
Código do Projeto: ${code}

DIRETRIZES DE EXTRAÇÃO:
1. Extraia o número da proposta/orçamento, data, valor total em Reais (R$), condições de pagamento e prazo de entrega prometido em dias.
2. Na lista de "items", extraia cada máquina, esteira, alimentador, datador ou peça com:
   - item_no (1, 2, 3...)
   - sku / modelo
   - description (descrição completa das características)
   - qty (quantidade)
   - voltage (voltagem: ex 220V Mono, 220V Tri, 380V Tri)
   - unit_price (R$) e total_price (R$)
   - custom_features (opcionais prometidos: esteira mais longa, bico corta-gota, fotocélula, guia, etc.)
3. Em "technical_notes", sintetize as principais exigências técnicas do escopo prometido.

Retorne EXCLUSIVAMENTE um objeto JSON válido no formato:
{
  "proposal_number": "Número da Proposta / Orçamento",
  "proposal_date": "YYYY-MM-DD",
  "total_value": 0.0,
  "payment_terms": "Condições de pagamento",
  "delivery_deadline_days": 30,
  "items": [
    {
      "item_no": 1,
      "sku": "MODELO",
      "description": "Descrição detalhada",
      "qty": 1,
      "voltage": "220V",
      "unit_price": 0.0,
      "total_price": 0.0,
      "custom_features": "Opcionais e promessas técnicas"
    }
  ],
  "technical_notes": "Resumo de exigências técnicas e promessas ao cliente"
}
`;

                const contentsParts = [];
                if (inlinePart) contentsParts.push(inlinePart);
                contentsParts.push({ text: prompt });

                const candidateModels = [
                    process.env.GEMINI_MODEL || 'gemini-1.5-flash',
                    'gemini-flash-latest',
                    'gemini-2.0-flash'
                ];

                for (const modelName of candidateModels) {
                    try {
                        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
                        const aiRes = await fetch(geminiUrl, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                contents: [{ parts: contentsParts }],
                                generationConfig: { responseMimeType: "application/json" }
                            })
                        });

                        if (aiRes.ok) {
                            const aiData = await aiRes.json();
                            if (aiData.candidates && aiData.candidates[0]?.content?.parts[0]) {
                                const raw = aiData.candidates[0].content.parts[0].text;
                                proposalData = cleanAndParseJSON(raw);
                                if (proposalData) break;
                            }
                        }
                    } catch (mErr) {
                        console.warn(`[PROPOSTA GEMINI] Erro no modelo ${modelName}:`, mErr.message);
                    }
                }
            } catch (aiErr) {
                console.warn('[PROPOSTA OCR] Falha ao extrair com IA:', aiErr.message);
            }
        }

        if (!proposalData) {
            proposalData = {
                proposal_number: 'N/A',
                proposal_date: new Date().toISOString().split('T')[0],
                total_value: 0,
                payment_terms: '',
                items: [],
                technical_notes: extractedText.substring(0, 500)
            };
        }

        // Atualizar no banco
        let chk = safeJsonParse(project.checklist, {});
        chk.aprovacao = true;
        if (!chk.aprovacao_user) chk.aprovacao_user = req.user ? (req.user.name || req.user.username) : 'Upload Proposta';
        if (!chk.aprovacao_date) chk.aprovacao_date = new Date().toISOString();

        await dbRun(`
            UPDATE projects SET
                commercial_proposal_data = ?,
                checklist = ?,
                lastUpdate = ?
            WHERE code = ?
        `, [
            JSON.stringify(proposalData),
            JSON.stringify(chk),
            new Date().toISOString(),
            code
        ]);

        const user = req.user ? (req.user.name || req.user.username) : 'Sistema';
        await recordAuditLog(code, user, `Proposta comercial anexada (${file.originalname}) e lida via IA por ${user}.`);

        res.json({
            success: true,
            message: 'Proposta Comercial anexada e processada com sucesso!',
            proposal: proposalData,
            fileUrl: '/' + relativePath,
            fileName: file.originalname
        });

    } catch (err) {
        console.error('[EXTRACT PROPOSAL ERROR]', err);
        res.status(500).json({ error: 'Erro ao processar proposta comercial: ' + err.message });
    }
});

// Helper de Fallback para extração textual de DANFE via Regex quando a IA não estiver disponível
function extractDanfeFallbackFromText(text, project) {
    if (!text || typeof text !== 'string') return null;

    let danfe_number = '';
    let danfe_series = '1';
    let danfe_date = '';
    let danfe_value = 0;
    let danfe_access_key = '';
    let danfe_cfop = '';
    let items = [];

    // Chave de Acesso (44 dígitos numéricos)
    const keyMatch = text.replace(/[\s.-]/g, '').match(/\b(\d{44})\b/);
    if (keyMatch) {
        danfe_access_key = keyMatch[1];
    }

    // Número da NF
    const numMatch = text.match(/(?:N[ºo°]\.?|N[úu]mero|NF-e)\s*[:.]?\s*(\d{1,9})/i) ||
                     text.match(/DANFE[\s\S]*?(\d{3}\.\d{3}\.\d{3}|\d{1,9})/i);
    if (numMatch) {
        danfe_number = numMatch[1].replace(/\D/g, '');
    }

    // Data de Emissão (DD/MM/YYYY)
    const dateMatch = text.match(/(?:DATA\s*(?:DA)?\s*EMISS[ÃA]O|EMISS[ÃA]O)[\s:]*(\d{2})[\/.-](\d{2})[\/.-](\d{4})/i);
    if (dateMatch) {
        danfe_date = `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`;
    }

    // Valor Total da NF
    const valMatch = text.match(/(?:VALOR\s*TOTAL\s*(?:DA\s*NOTA|DO\s*PRODUTO)|TOTAL\s*DA\s*NOTA)[\s:]*R?\$?\s*([\d.]+,\d{2})/i) ||
                     text.match(/V\.\s*TOTAL[^\d]*([\d.]+,\d{2})/i);
    if (valMatch) {
        const cleanVal = valMatch[1].replace(/\./g, '').replace(',', '.');
        danfe_value = parseFloat(cleanVal) || 0;
    }

    // CFOP
    const cfopMatch = text.match(/\b(5\d{3}|6\d{3})\b/);
    if (cfopMatch) danfe_cfop = cfopMatch[1];

    // Se houver SKU no projeto, sugerir como item principal inicial
    if (project && project.sku) {
        items.push({
            item_no: 1,
            code: project.sku || 'MÁQUINA',
            description: project.project_name || project.sku || 'Máquina / Equipamento Faturado',
            ncm: '',
            cfop: danfe_cfop || '5102',
            qty: 1,
            unit_price: danfe_value || 0,
            total_price: danfe_value || 0
        });
    }

    return {
        danfe_number,
        danfe_series,
        danfe_date: danfe_date || new Date().toISOString().split('T')[0],
        danfe_value,
        danfe_access_key,
        danfe_cfop,
        natureza_operacao: 'Venda de mercadoria',
        items
    };
}

// POST /api/projects/:code/extract-danfe - Lê e processa Nota Fiscal (DANFE) via Gemini AI ou anexo existente
app.post('/api/projects/:code/extract-danfe', authenticateToken, upload.single('file'), async (req, res) => {
    const { code } = req.params;
    let file = req.file;

    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            if (file && fs.existsSync(file.path)) fs.unlinkSync(file.path);
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }

        let filePathToParse = '';
        let originalName = '';
        let fileMime = '';
        let relativePath = '';

        if (file) {
            relativePath = 'uploads/' + file.filename;
            filePathToParse = file.path;
            originalName = file.originalname;
            fileMime = file.mimetype || '';

            // Remover anexo antigo de DANFE se já existia
            const oldAttach = await dbGet("SELECT * FROM attachments WHERE projectCode = ? AND phase = 'danfe_venda'", [code]);
            if (oldAttach) {
                const oldFullPath = path.join(__dirname, oldAttach.filePath);
                if (fs.existsSync(oldFullPath)) {
                    try { fs.unlinkSync(oldFullPath); } catch(e){}
                }
                await dbRun('DELETE FROM attachments WHERE id = ?', [oldAttach.id]);
            }

            // Salvar novo anexo
            await dbRun(`INSERT INTO attachments (
                projectCode, phase, fileName, fileType, filePath, dateAdded
            ) VALUES (?, 'danfe_venda', ?, ?, ?, ?)`, [
                code, file.originalname, file.mimetype, relativePath, new Date().toISOString()
            ]);
        } else {
            // Suporte para re-extrair de anexo já existente no projeto!
            const existingAttach = await dbGet("SELECT * FROM attachments WHERE projectCode = ? AND (phase = 'danfe_venda' OR phase = 'danfe' OR fileName LIKE '%danfe%') ORDER BY id DESC LIMIT 1", [code]);
            if (!existingAttach) {
                return res.status(400).json({ error: 'Nenhum arquivo de DANFE enviado e nenhum anexo anterior encontrado para este projeto.' });
            }
            filePathToParse = path.join(__dirname, existingAttach.filePath);
            if (!fs.existsSync(filePathToParse)) {
                return res.status(404).json({ error: 'O arquivo físico da DANFE anexada não foi encontrado no servidor.' });
            }
            relativePath = existingAttach.filePath;
            originalName = existingAttach.fileName;
            fileMime = existingAttach.fileType || '';
        }

        // Extração de texto bruto via pdf-parse
        let extractedText = '';
        if (fileMime.includes('pdf') || originalName.toLowerCase().endsWith('.pdf')) {
            try {
                const dataBuffer = fs.readFileSync(filePathToParse);
                const pdfData = await pdfParse(dataBuffer);
                extractedText = pdfData.text || '';
            } catch (pdfErr) {
                console.warn('[DANFE OCR] Falha ao extrair texto com pdf-parse:', pdfErr.message);
            }
        }

        // Preparar multimodal
        let inlinePart = null;
        try {
            const fileBuffer = fs.readFileSync(filePathToParse);
            let mime = fileMime;
            const lowerName = originalName.toLowerCase();
            if (lowerName.endsWith('.pdf') || fileMime.includes('pdf')) {
                mime = 'application/pdf';
            } else if (lowerName.endsWith('.png')) {
                mime = 'image/png';
            } else if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
                mime = 'image/jpeg';
            }
            if (mime === 'application/pdf' || mime.startsWith('image/')) {
                inlinePart = {
                    inlineData: {
                        mimeType: mime,
                        data: fileBuffer.toString('base64')
                    }
                };
            }
        } catch (bufErr) {
            console.warn('[DANFE OCR] Falha ao preparar inlineData:', bufErr.message);
        }

        let danfeData = null;
        const apiKey = process.env.GEMINI_API_KEY;

        if (apiKey && apiKey.trim() !== '') {
            try {
                const prompt = `
Você é o Especialista Fiscal e de Expedição da Tecfag.
Sua missão é extrair com precisão cirúrgica absoluta todos os dados da NOTA FISCAL ELETRÔNICA (DANFE) anexada emitida para o cliente.

Texto Bruto Extraído:
"""
${extractedText.substring(0, 45000)}
"""

Cliente do Projeto: ${project.client || ''}
CNPJ: ${project.cnpj || ''}

DIRETRIZES DE EXTRAÇÃO:
1. Extraia o Número da Nota Fiscal (Nº NF-e), a Série, a Data de Emissão (YYYY-MM-DD), a Chave de Acesso de 44 dígitos (somente números), o Valor Total da Nota Fiscal (R$), Natureza da Operação e o CFOP principal.
2. Na lista de "items", extraia cada item faturado na DANFE com item_no, code/sku, description, ncm, cfop, qty, unit_price e total_price.

Retorne EXCLUSIVAMENTE um objeto JSON válido no formato:
{
  "danfe_number": "12345",
  "danfe_series": "1",
  "danfe_date": "YYYY-MM-DD",
  "danfe_value": 0.0,
  "danfe_access_key": "44 dígitos numéricos",
  "danfe_cfop": "5102",
  "natureza_operacao": "Venda de mercadoria",
  "items": [
    {
      "item_no": 1,
      "code": "CODIGO_PRODUTO",
      "description": "Descrição do item na nota",
      "ncm": "8422.30.29",
      "cfop": "5102",
      "qty": 1,
      "unit_price": 0.0,
      "total_price": 0.0
    }
  ]
}
`;

                const contentsParts = [];
                if (inlinePart) contentsParts.push(inlinePart);
                contentsParts.push({ text: prompt });

                const candidateModels = [
                    process.env.GEMINI_MODEL || 'gemini-1.5-flash',
                    'gemini-flash-latest',
                    'gemini-2.0-flash'
                ];

                for (const modelName of candidateModels) {
                    try {
                        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
                        const aiRes = await fetch(geminiUrl, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                contents: [{ parts: contentsParts }],
                                generationConfig: { responseMimeType: "application/json" }
                            })
                        });

                        if (aiRes.ok) {
                            const aiData = await aiRes.json();
                            if (aiData.candidates && aiData.candidates[0]?.content?.parts[0]) {
                                const raw = aiData.candidates[0].content.parts[0].text;
                                danfeData = cleanAndParseJSON(raw);
                                if (danfeData) break;
                            }
                        }
                    } catch (mErr) {
                        console.warn(`[DANFE GEMINI] Erro no modelo ${modelName}:`, mErr.message);
                    }
                }
            } catch (aiErr) {
                console.warn('[DANFE OCR] Falha ao extrair com IA:', aiErr.message);
            }
        }

        // Fallback textual caso IA não retorne ou não haja chave
        if (!danfeData || !danfeData.danfe_number) {
            const fallback = extractDanfeFallbackFromText(extractedText, project);
            if (fallback) {
                danfeData = {
                    ...fallback,
                    ...(danfeData || {})
                };
                if (!danfeData.items || danfeData.items.length === 0) {
                    danfeData.items = fallback.items || [];
                }
            }
        }

        if (!danfeData) {
            danfeData = {
                danfe_number: '',
                danfe_series: '1',
                danfe_date: new Date().toISOString().split('T')[0],
                danfe_value: 0,
                danfe_access_key: '',
                danfe_cfop: '',
                items: []
            };
        }

        // Padronização e compatibilidade de chaves
        danfeData.danfe_number = danfeData.danfe_number || danfeData.number || '';
        danfeData.number = danfeData.danfe_number;
        danfeData.danfe_date = danfeData.danfe_date || danfeData.date || new Date().toISOString().split('T')[0];
        danfeData.date = danfeData.danfe_date;
        danfeData.danfe_value = parseFloat(danfeData.danfe_value || danfeData.total_value || 0);
        danfeData.total_value = danfeData.danfe_value;
        danfeData.danfe_access_key = danfeData.danfe_access_key || danfeData.access_key || '';
        danfeData.access_key = danfeData.danfe_access_key;
        danfeData.items = Array.isArray(danfeData.items) ? danfeData.items : [];

        // Atualizar no banco
        await dbRun(`
            UPDATE projects SET
                danfe_number = ?,
                danfe_date = ?,
                danfe_value = ?,
                danfe_access_key = ?,
                danfe_items = ?,
                delivery_invoice = COALESCE(?, delivery_invoice),
                lastUpdate = ?
            WHERE code = ?
        `, [
            danfeData.danfe_number || null,
            danfeData.danfe_date || null,
            danfeData.danfe_value || 0,
            danfeData.danfe_access_key || null,
            JSON.stringify(danfeData.items || []),
            danfeData.danfe_number || null,
            new Date().toISOString(),
            code
        ]);

        const user = req.user ? (req.user.name || req.user.username) : 'Sistema';
        await recordAuditLog(code, user, `DANFE / Nota Fiscal processada (${originalName}) e itens registrados por ${user}. NF nº ${danfeData.danfe_number || '-'}. Total de itens: ${danfeData.items.length}.`);

        res.json({
            success: true,
            message: 'DANFE / Nota Fiscal processada e itens registrados com sucesso!',
            danfe: danfeData,
            danfeData: danfeData,
            fileUrl: '/' + relativePath,
            fileName: originalName
        });

    } catch (err) {
        console.error('[EXTRACT DANFE ERROR]', err);
        res.status(500).json({ error: 'Erro ao processar DANFE: ' + err.message });
    }
});

// POST /api/projects/:code/align-commercial-fiscal - Cruza Proposta Comercial vs DANFE e gera alinhamento técnico
app.post('/api/projects/:code/align-commercial-fiscal', authenticateToken, async (req, res) => {
    const { code } = req.params;

    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }

        const proposal = safeJsonParse(project.commercial_proposal_data, null);
        let danfeItems = safeJsonParse(project.danfe_items, []);
        const setupSpecs = safeJsonParse(project.setup_specs, {});

        // Fallback inteligente: se danfeItems estiver vazio, buscar das ordens de importação (stock_order_items)
        if (!danfeItems || danfeItems.length === 0) {
            const shortCode = code.replace(/^PRJTEC0+/, 'PRJ');
            const linkedOrders = await dbAll(
                'SELECT id, po_number, supplier_name, invoice_number FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number = ? OR po_number LIKE ?',
                [code, shortCode, `PO-${shortCode}`, `PO-${shortCode}-%`]
            );
            if (linkedOrders && linkedOrders.length > 0) {
                const orderIds = linkedOrders.map(o => o.id);
                const placeholders = orderIds.map(() => '?').join(',');
                const orderItems = await dbAll(
                    `SELECT soi.*, so.supplier_name, so.po_number 
                     FROM stock_order_items soi
                     JOIN stock_orders so ON soi.order_id = so.id
                     WHERE soi.order_id IN (${placeholders})`,
                    orderIds
                );
                if (orderItems && orderItems.length > 0) {
                    danfeItems = orderItems.map((oi, idx) => ({
                        item_no: idx + 1,
                        code: oi.tecfag_sku || oi.sku,
                        description: `[${oi.supplier_name || 'Importado'}] ${oi.description || oi.sku}`,
                        qty: oi.qty_ordered || 1,
                        unit_price: oi.unit_price_fob || 0,
                        total_price: oi.total_price_fob || 0,
                        supplier: oi.supplier_name,
                        po_number: oi.po_number
                    }));

                    // Manter itens de importação apenas em memória caso a DANFE de venda ainda não esteja anexada
                }
            }
        }

        // Se não houver proposta comercial anexada, estruturar escopo a partir do card, especificações e diagnóstico
        const proposalScope = proposal || {
            aviso: "Proposta Comercial em PDF não foi anexada no Card 1. O escopo comercial foi reconstruído com base no cadastro do projeto e especificações técnicas alinhadas.",
            nome_projeto: project.project_name || project.sku || 'Linha / Equipamento',
            cliente: project.client,
            sku_base: project.sku,
            especificacoes_tecnicas: setupSpecs,
            diagnostico_comercial: project.diagnostico || 'Sem diagnóstico adicional'
        };

        if (!proposal && (!danfeItems || danfeItems.length === 0) && Object.keys(setupSpecs).length === 0) {
            return res.status(400).json({ error: 'Para realizar o cruzamento, anexe a Proposta Comercial (Card 1) ou verifique se há DANFEs/Ordens de Importação com itens cadastrados.' });
        }

        const apiKey = process.env.GEMINI_API_KEY;
        if (!apiKey) {
            return res.status(500).json({ error: 'Chave GEMINI_API_KEY não configurada no servidor.' });
        }

        const prompt = `
Você é o Auditor Sênior de Qualidade, Engenharia e Comércio da Tecfag.
Realize um cruzamento minucioso entre o que foi PROMETIDO COMERCIALMENTE ao cliente e o que foi FATURADO/IMPORTADO (DANFEs e Ordens de Importação), gerando também as diretrizes exatas para a Ficha Técnica de Engenharia e Montagem no SAT.

DADOS DO PROJETO:
- Código: ${project.code}
- Cliente: ${project.client}
- Modelo Base Cadastrado (SKU): ${project.sku}
- Nome do Projeto: ${project.project_name || project.sku || 'N/A'}

PROPOSTA COMERCIAL / ESCOPO VENDIDO:
${JSON.stringify(proposalScope, null, 2)}

DANFE / NOTAS FISCAIS & ITENS IMPORTADOS:
- Nº da NF: ${project.danfe_number || 'Não informado'}
- Data Emissão: ${project.danfe_date || 'Não informado'}
- Valor Total NF: R$ ${project.danfe_value || 0}
- Chave de Acesso: ${project.danfe_access_key || 'Não informado'}
- Itens das Notas / Ordens de Importação:
${JSON.stringify(danfeItems, null, 2)}

ESPECIFICAÇÕES TÉCNICAS ATUAIS DO CARD:
${JSON.stringify(setupSpecs, null, 2)}

SUA MISSÃO:
1. Comparar os itens e equipamentos prometidos com os itens faturados/importados (quantidades, modelos e complementos).
2. Listar claramente quaisquer DIVERGÊNCIAS, ITENS FALTANTES ou OBSERVAÇÕES DE INTEGRAÇÃO.
3. Identificar TODOS os opcionais, customizações técnicas, voltagem elétrica, esteiras ou acessórios prometidos ao cliente que a Engenharia/Oficina DEVE garantir na preparação física da máquina.
4. Extrair e preencher os parâmetros recomendados para a Ficha Técnica de Engenharia (voltagem, tipo de solda/tampa, formato da embalagem, dosador, esteiras, etc.).

Retorne EXCLUSIVAMENTE um objeto JSON no formato:
{
  "status_conformidade": "CONFORME" | "DIVERGENTE" | "ALERTA_TECNICO",
  "resumo_executivo": "Texto com o sumário claro da conferência para o gestor",
  "conferencia_itens": [
    {
      "equipamento": "Nome do equipamento",
      "qtd_proposta": 1,
      "qtd_danfe": 1,
      "status": "OK" | "DIVERGENTE",
      "observacao": "Detalhe da conferência"
    }
  ],
  "alertas_engenharia": [
    "Alerta 1: Voltagem prometida...",
    "Alerta 2: Opcional de esteira..."
  ],
  "parametros_sugeridos_engenharia": {
    "tensao_eletrica": "220V Tri ou 380V Tri",
    "fechamento_solda": "Tipo de selagem/tampa",
    "formato_embalagem": "Formato prometido",
    "dosador": "Tipo de dosador",
    "obs_startup": "Instruções específicas para a oficina de testes e setup"
  }
}
`;

        const candidateModels = [
            process.env.GEMINI_MODEL || 'gemini-1.5-flash',
            'gemini-flash-latest',
            'gemini-2.0-flash'
        ];

        let auditResult = null;
        for (const modelName of candidateModels) {
            try {
                const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
                const aiRes = await fetch(geminiUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: prompt }] }],
                        generationConfig: { responseMimeType: "application/json" }
                    })
                });

                if (aiRes.ok) {
                    const aiData = await aiRes.json();
                    if (aiData.candidates && aiData.candidates[0]?.content?.parts[0]) {
                        const rawJson = aiData.candidates[0].content.parts[0].text;
                        auditResult = cleanAndParseJSON(rawJson);
                        if (auditResult) break;
                    }
                }
            } catch (mErr) {
                console.warn(`[ALIGN GEMINI] Erro no modelo ${modelName}:`, mErr.message);
            }
        }

        if (!auditResult) {
            throw new Error('Não foi possível obter resposta válida da IA para o cruzamento.');
        }

        // Salvar resumo no banco
        await dbRun(`
            UPDATE projects SET
                commercial_alignment_summary = ?,
                lastUpdate = ?
            WHERE code = ?
        `, [
            JSON.stringify(auditResult),
            new Date().toISOString(),
            code
        ]);

        const user = req.user ? (req.user.name || req.user.username) : 'Sistema';
        await recordAuditLog(code, user, `Auditoria e Cruzamento Proposta vs DANFE realizado por ${user}. Status: ${auditResult.status_conformidade || 'CONCLUÍDO'}.`);

        res.json({
            success: true,
            alignment: auditResult
        });

    } catch (err) {
        console.error('[ALIGN COMMERCIAL FISCAL ERROR]', err);
        res.status(500).json({ error: 'Erro ao cruzar proposta e DANFE: ' + err.message });
    }
});

// DELETE /api/projects/:code/commercial-document/:docType - Exclui/desvincula Proposta ou DANFE anexada por engano
app.delete('/api/projects/:code/commercial-document/:docType', authenticateToken, async (req, res) => {
    const { code, docType } = req.params;
    const user = req.user ? (req.user.name || req.user.username) : 'Sistema';

    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }

        if (docType === 'proposta') {
            const attach = await dbGet("SELECT * FROM attachments WHERE projectCode = ? AND phase = 'proposta_comercial'", [code]);
            if (attach && attach.filePath) {
                const fullP = path.join(__dirname, attach.filePath);
                try { if (fs.existsSync(fullP)) fs.unlinkSync(fullP); } catch(e){}
                await dbRun('DELETE FROM attachments WHERE id = ?', [attach.id]);
            }
            await dbRun(`
                UPDATE projects SET
                    commercial_proposal_data = NULL,
                    commercial_alignment_summary = NULL,
                    lastUpdate = ?
                WHERE code = ?
            `, [new Date().toISOString(), code]);

            await recordAuditLog(code, user, `Proposta comercial desvinculada/removida por ${user}.`);
            return res.json({ success: true, message: 'Proposta Comercial desvinculada com sucesso!' });
        } else if (docType === 'danfe') {
            const attach = await dbGet("SELECT * FROM attachments WHERE projectCode = ? AND phase = 'danfe_venda'", [code]);
            if (attach && attach.filePath) {
                const fullP = path.join(__dirname, attach.filePath);
                try { if (fs.existsSync(fullP)) fs.unlinkSync(fullP); } catch(e){}
                await dbRun('DELETE FROM attachments WHERE id = ?', [attach.id]);
            }
            await dbRun(`
                UPDATE projects SET
                    danfe_number = NULL,
                    danfe_date = NULL,
                    danfe_value = 0,
                    danfe_access_key = NULL,
                    danfe_items = '[]',
                    commercial_alignment_summary = NULL,
                    lastUpdate = ?
                WHERE code = ?
            `, [new Date().toISOString(), code]);

            await recordAuditLog(code, user, `DANFE / Nota Fiscal desvinculada/removida por ${user}.`);
            return res.json({ success: true, message: 'DANFE / Nota Fiscal desvinculada com sucesso!' });
        } else {
            return res.status(400).json({ error: 'Tipo de documento inválido. Use "proposta" ou "danfe".' });
        }
    } catch (err) {
        console.error('[DELETE COMMERCIAL DOC ERROR]', err);
        res.status(500).json({ error: 'Erro ao desvincular documento: ' + err.message });
    }
});

// ==========================================
// MÓDULO COPILOT & COMUNICAÇÕES DE PROJETOS
// ==========================================

async function ensureCommunicationsTable() {
    try {
        await dbRun(`
            CREATE TABLE IF NOT EXISTS project_communications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_code TEXT NOT NULL,
                type TEXT NOT NULL,
                role TEXT,
                sender TEXT,
                recipient TEXT,
                subject TEXT,
                message TEXT NOT NULL,
                metadata TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await dbRun(`CREATE INDEX IF NOT EXISTS idx_prj_comm_code ON project_communications(project_code)`);
    } catch(e) {
        console.warn('[ENSURE COMM TABLE]', e.message);
    }
}

const COPILOT_FALLBACK_SELLERS = [
    { name: 'Diana', email: 'vendas14@tecfag.com.br', legacy_key: 'vendas', role_label: 'Vendedor(a)', active: 1 },
    { name: 'Alex', email: 'vendas21@tecfag.com.br', legacy_key: 'vendas1', role_label: 'Vendedor(a)', active: 1 },
    { name: 'Jhordan', email: 'vendas4@tecfag.com.br', legacy_key: 'vendas2', role_label: 'Vendedor(a)', active: 1 },
    { name: 'Nardeli', email: 'vendas17@tecfag.com.br', legacy_key: 'vendas3', role_label: 'Vendedor(a)', active: 1 },
    { name: 'Lucas Rosenvaldo', email: 'vendas19@tecfag.com.br', legacy_key: 'vendas4', role_label: 'Vendedor(a)', active: 1 },
    { name: 'Guilherme', email: 'vendas18@tecfag.com.br', legacy_key: 'vendas18', role_label: 'Vendedor(a)', active: 1 },
    { name: 'Adriano Ordonho', email: 'vendas20@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', active: 1 },
    { name: 'Beatriz Ribeiro', email: 'vendas7@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', active: 1 },
    { name: 'Denis Menezes', email: 'vendas1@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', active: 1 },
    { name: 'Denise Gomes', email: 'vendas16@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', active: 1 },
    { name: 'Evelyn Silveira', email: 'vendas22@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', active: 1 },
    { name: 'Keicy Cardoso', email: 'vendas21@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', active: 1 },
    { name: 'Melissa Gomes', email: 'vendas3@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', active: 1 },
    { name: 'Pamela Titato', email: 'vendas8@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', active: 1 },
    { name: 'Victor Goes', email: 'vendas12@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', active: 1 },
    { name: 'Déborah Rayane', email: 'vendas15@tecfag.com.br', legacy_key: null, role_label: 'Vendedor(a)', active: 1 },
    { name: 'Vinicius Vidotti', email: 'vendas9@tecfag.com.br', legacy_key: 'gerente_comercial', role_label: 'Gerente Comercial', active: 1 }
];

const COPILOT_VALID_TECFAG_MAILBOXES = new Set([
    'gilson@tecfag.com.br',
    'projetos@grupo.tecfag.com.br',
    'projetos@tecfag.com.br',
    'engenharia@tecfag.com.br',
    'contato@tecfag.com.br',
    'adm@tecfag.com.br',
    'admin@tecfag.com.br',
    'vendas@tecfag.com.br',
    'comercial@tecfag.com.br',
    'compras@tecfag.com.br',
    'importacao@tecfag.com.br',
    'logistica@tecfag.com.br',
    'estoque@tecfag.com.br',
    'almoxarifado@tecfag.com.br',
    'almoxarifado1@tecfag.com.br',
    'almoxarifado2@tecfag.com.br',
    'assistencia@tecfag.com.br',
    'assistencia4@tecfag.com.br',
    'assistencia6@tecfag.com.br',
    'assistencia7@tecfag.com.br',
    'suporte@tecfag.com.br',
    'suporte2@tecfag.com.br',
    'financeiro@tecfag.com.br',
    'financeiro3@tecfag.com.br',
    'faturamento@tecfag.com.br',
    'fiscal@tecfag.com.br',
    'gerente@tecfag.com.br',
    'diretoria@tecfag.com.br',
    'rh@tecfag.com.br',
    'ti@tecfag.com.br',
    'mrp@tecfag.com.br'
]);

const COPILOT_SECTOR_WORDS = new Set([
    'vendas', 'comercial', 'compras', 'importacao', 'logistica', 'estoque',
    'almoxarifado', 'assistencia', 'suporte', 'financeiro', 'faturamento',
    'fiscal', 'gerente', 'gerencia', 'diretoria', 'engenharia', 'projetos',
    'adm', 'admin', 'administrativo', 'contato', 'atendimento', 'rh', 'ti', 'mrp'
]);

function normalizeCopilotToken(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

async function getCopilotTeamAndSellersContext(project, options = {}) {
    let allSellers = [];
    try {
        allSellers = await dbAll('SELECT * FROM commercial_sellers ORDER BY active DESC, id ASC');
    } catch (e) {}
    if (!Array.isArray(allSellers) || allSellers.length === 0) {
        allSellers = COPILOT_FALLBACK_SELLERS;
    }
    const activeSellers = allSellers.filter(s => Number(s.active) !== 0);

    const cardSellers = [];
    const seenSellerKeys = new Set();
    const pushCardSeller = (sObj) => {
        if (!sObj || (!sObj.email && !sObj.name)) return;
        const emailLower = String(sObj.email || '').trim().toLowerCase();
        const key = `${sObj.id || ''}|${emailLower}|${normalizeCopilotToken(sObj.name)}`;
        if (seenSellerKeys.has(key)) return;
        seenSellerKeys.add(key);
        cardSellers.push({
            id: sObj.id || null,
            name: sObj.name || emailLower,
            email: emailLower,
            role_label: sObj.role_label || 'Vendedor(a)'
        });
    };

    const matchSellerCandidate = (rawVal) => {
        if (!rawVal) return null;
        const trimmed = String(rawVal).trim();
        if (!trimmed || trimmed === '-' || trimmed === '--' || trimmed === 'S/V' || trimmed.toLowerCase() === 'admin') {
            return null;
        }
        const lower = trimmed.toLowerCase();
        const norm = normalizeCopilotToken(trimmed);

        if (!lower.includes('@')) {
            const byLegacy = allSellers.find(s => s.legacy_key && s.legacy_key.toLowerCase() === lower);
            if (byLegacy) return byLegacy;
        }
        const byExactName = activeSellers.find(s => normalizeCopilotToken(s.name) === norm)
            || allSellers.find(s => normalizeCopilotToken(s.name) === norm);
        if (byExactName) return byExactName;

        if (lower.includes('@')) {
            if (lower === 'vendas6@tecfag.com.br' || lower === 'contato@tecfag.com.br') {
                return { id: null, name: 'Patrícia', email: 'contato@tecfag.com.br', role_label: 'Atendimento / Estoque' };
            }
            const byEmail = activeSellers.find(s => (s.email || '').toLowerCase() === lower)
                || allSellers.find(s => (s.email || '').toLowerCase() === lower);
            if (byEmail) return byEmail;
        }

        const byFirstName = activeSellers.find(s => {
            const first = normalizeCopilotToken(s.name).split(/\s+/)[0];
            return first && first.length >= 3 && (norm === first || norm.startsWith(first + ' '));
        });
        if (byFirstName) return byFirstName;

        if (lower === 'vendas6' || norm === 'patricia') {
            return { id: null, name: 'Patrícia', email: 'contato@tecfag.com.br', role_label: 'Atendimento / Estoque' };
        }
        return null;
    };

    if (project) {
        let chk = {};
        try { chk = project.checklist ? (typeof project.checklist === 'object' ? project.checklist : JSON.parse(project.checklist)) : {}; } catch (e) {}

        let rawSellers = null;
        try {
            rawSellers = project.sellers_json
                ? (typeof project.sellers_json === 'object' ? project.sellers_json : JSON.parse(project.sellers_json))
                : null;
        } catch (e) {}
        if ((!Array.isArray(rawSellers) || rawSellers.length === 0) && Array.isArray(chk.sellers) && chk.sellers.length > 0) {
            rawSellers = chk.sellers;
        }

        if (Array.isArray(rawSellers) && rawSellers.length > 0) {
            rawSellers.forEach(entry => {
                if (typeof entry === 'number' || (typeof entry === 'string' && /^\d+$/.test(entry.trim()))) {
                    const found = allSellers.find(s => Number(s.id) === Number(entry));
                    if (found) pushCardSeller(found);
                } else if (typeof entry === 'string') {
                    const m = matchSellerCandidate(entry);
                    if (m) pushCardSeller(m);
                } else if (entry && typeof entry === 'object') {
                    if (entry.id) {
                        const byId = allSellers.find(s => Number(s.id) === Number(entry.id));
                        if (byId) {
                            pushCardSeller(byId);
                            return;
                        }
                    }
                    const m = matchSellerCandidate(entry.email || entry.name || entry.username);
                    if (m) pushCardSeller(m);
                    else if (entry.email) pushCardSeller(entry);
                }
            });
        }

        if (cardSellers.length === 0) {
            const contactEmailLower = String(project.contact_email || '').trim().toLowerCase();
            const isExternalClientContact = contactEmailLower && !contactEmailLower.endsWith('tecfag.com.br');
            const fallbackCandidates = [
                chk.diagnostico_user,
                isExternalClientContact ? null : project.contact,
                chk.aprovacao_user,
                chk.contrato_user
            ];
            for (const cand of fallbackCandidates) {
                if (!cand) continue;
                const parts = String(cand).split(/[,;/]+/).map(s => s.trim()).filter(Boolean);
                for (const p of parts) {
                    const m = matchSellerCandidate(p);
                    if (m) pushCardSeller(m);
                }
                if (cardSellers.length > 0) break;
            }
        }
    }

    let supplierInfo = null;
    if (project && options && options.includeSupplier) {
        try {
            let suppRow = null;
            if (project.code) {
                const linkedOrder = await dbGet(
                    `SELECT supplier_id, supplier_name FROM stock_orders
                     WHERE project_code = ? OR linked_projects_json LIKE ?
                     ORDER BY id DESC LIMIT 1`,
                    [project.code, `%"${project.code}"%`]
                );
                if (linkedOrder && linkedOrder.supplier_id) {
                    suppRow = await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [linkedOrder.supplier_id]);
                } else if (linkedOrder && linkedOrder.supplier_name) {
                    suppRow = await dbGet('SELECT * FROM stock_suppliers WHERE LOWER(name) = LOWER(?) LIMIT 1', [linkedOrder.supplier_name]);
                }
            }
            if (!suppRow && project.import_supplier) {
                suppRow = await dbGet('SELECT * FROM stock_suppliers WHERE LOWER(name) = LOWER(?) OR LOWER(name) LIKE LOWER(?) LIMIT 1', [
                    project.import_supplier.trim(),
                    `%${project.import_supplier.trim()}%`
                ]);
            }
            if (suppRow && (suppRow.contact_email || suppRow.contact_person)) {
                supplierInfo = {
                    name: suppRow.name,
                    contact_person: suppRow.contact_person || '',
                    contact_email: suppRow.contact_email || ''
                };
            }
        } catch (e) {}
    }

    return { allSellers, activeSellers, cardSellers, supplierInfo };
}

function resolvePersonNameToTecfagEmail(nameOrLocalPart, cardSellers, allSellers, project) {
    const clean = normalizeCopilotToken(String(nameOrLocalPart || '').replace(/[\[\]()*<>]/g, ' ').replace(/[._-]+/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return null;

    if (
        (clean === 'vendedor' || clean === 'vendedora' || clean === 'vendedor responsavel' || clean === 'vendedor deste processo') &&
        Array.isArray(cardSellers) && cardSellers.length > 0
    ) {
        return cardSellers.map(s => s.email).filter(Boolean).join(', ');
    }

    // Nunca converter nomes de departamentos, setores ou caixas funcionais (ex: almoxarifado@, vendas@, comercial@, projetos@)
    if (COPILOT_SECTOR_WORDS.has(clean) || /^(vendas|almoxarifado|financeiro|assistencia|suporte|comercial|compras|estoque)\d+$/.test(clean)) {
        return null;
    }

    const cleanWords = clean.split(/\s+/).filter(Boolean);
    const firstWord = cleanWords[0] || '';
    const isMultiWord = cleanWords.length >= 2;

    const matchesAllWords = (targetFullName) => {
        const targetWords = normalizeCopilotToken(targetFullName).split(/\s+/).filter(Boolean);
        if (targetWords.length === 0) return false;
        return cleanWords.every(w => targetWords.includes(w));
    };

    // 1. Prioridade máxima: Vendedor(es) vinculado(s) diretamente ao card atual
    if (Array.isArray(cardSellers) && cardSellers.length > 0) {
        if (isMultiWord) {
            const fromCardFull = cardSellers.find(s => matchesAllWords(s.name));
            if (fromCardFull && fromCardFull.email) return fromCardFull.email;
        } else if (firstWord.length >= 3) {
            const fromCardFirst = cardSellers.find(s => normalizeCopilotToken(s.name).split(/\s+/)[0] === firstWord);
            if (fromCardFirst && fromCardFirst.email) return fromCardFirst.email;
        }
    }

    // 2. Diretório completo de vendedores comerciais (commercial_sellers) — apenas nomes de pessoas, nunca legacy_key
    const sellersList = Array.isArray(allSellers) && allSellers.length > 0 ? allSellers : COPILOT_FALLBACK_SELLERS;
    const activeList = sellersList.filter(s => Number(s.active) !== 0);

    if (isMultiWord) {
        // Quando há nome + sobrenome (ex: adriano.ordonho vs guilherme.carminato), TODAS as palavras devem existir no nome do vendedor
        const multiMatches = activeList.filter(s => matchesAllWords(s.name));
        const uniqueEmails = [...new Set(multiMatches.map(s => (s.email || '').toLowerCase()).filter(Boolean))];
        if (uniqueEmails.length === 1) return uniqueEmails[0];
    } else if (firstWord.length >= 3) {
        // Se for apenas 1º nome e o técnico deste card tiver esse mesmo 1º nome (ex: Técnico Guilherme Carminato), não redirecionar para vendedor homônimo
        const techFirstWord = project && project.tech ? normalizeCopilotToken(project.tech).split(/\s+/)[0] : '';
        if (!techFirstWord || techFirstWord !== firstWord) {
            const firstMatches = activeList.filter(s => normalizeCopilotToken(s.name).split(/\s+/)[0] === firstWord);
            const uniqueEmails = [...new Set(firstMatches.map(s => (s.email || '').toLowerCase()).filter(Boolean))];
            if (uniqueEmails.length === 1) return uniqueEmails[0];
        }
    }

    // 3. Apenas nomes próprios de pessoas da equipe interna (zero palavras de setor/departamento)
    const internalPersonAliases = {
        'fernando': 'projetos@grupo.tecfag.com.br',
        'joao lanza': 'projetos@grupo.tecfag.com.br',
        'gilson': 'gilson@tecfag.com.br',
        'gilson donato': 'gilson@tecfag.com.br',
        'patricia': 'contato@tecfag.com.br',
        'marcio': 'almoxarifado2@tecfag.com.br',
        'marcio floriano': 'almoxarifado2@tecfag.com.br',
        'vinicius': 'vendas9@tecfag.com.br',
        'vinicius vidotti': 'vendas9@tecfag.com.br',
        'jhenifer': 'adm@tecfag.com.br',
        'heilio': 'assistencia6@tecfag.com.br',
        'tarcisio': 'suporte2@tecfag.com.br'
    };
    if (internalPersonAliases[clean]) return internalPersonAliases[clean];

    return null;
}

function fixEmailSpellingTyposOnly(rawField) {
    if (!rawField) return '';
    return String(rawField)
        .split(/[,;]+/)
        .map(part => {
            const trimmed = part.trim();
            if (!trimmed) return '';
            return trimmed
                .replace(/\bvedas(\d+)@tecfag\.com\.br\b/gi, 'vendas$1@tecfag.com.br')
                .replace(/\boperaciona@valempack\.com\.br\b/gi, 'operacional@valempack.com.br');
        })
        .filter(Boolean)
        .join(', ');
}

function normalizeCopilotRecipientField(rawField, cardSellers, allSellers, project) {
    if (!rawField) return '';
    const str = String(rawField).replace(/\*+/g, '').trim();
    if (
        !str ||
        str === '-' ||
        /^\[.*\]$/.test(str) ||
        ['nenhum', 'vazio', 'n/a', 'nao aplicavel', 'não aplicável', 'a definir'].includes(str.toLowerCase())
    ) {
        return '';
    }

    const validTecfagSet = new Set(COPILOT_VALID_TECFAG_MAILBOXES);
    (Array.isArray(allSellers) ? allSellers : COPILOT_FALLBACK_SELLERS).forEach(s => {
        if (s && s.email) validTecfagSet.add(String(s.email).trim().toLowerCase());
    });

    const parts = str.split(/[,;]+/).map(p => p.trim()).filter(Boolean);
    const resolvedEmails = [];
    const seen = new Set();

    const addEmailList = (emailStr) => {
        if (!emailStr) return;
        String(emailStr).split(/[,;]+/).map(x => x.trim()).filter(Boolean).forEach(em => {
            const key = em.toLowerCase();
            if (!seen.has(key)) {
                seen.add(key);
                resolvedEmails.push(em);
            }
        });
    };

    for (const part of parts) {
        const angleMatch = part.match(/<([^<>@\s]+@[^<>@\s]+)>/);
        const rawEmailMatch = angleMatch ? angleMatch[1] : (part.match(/([a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/) || [])[1];

        if (rawEmailMatch) {
            let emailLower = rawEmailMatch.trim().toLowerCase();

            const vedasTypo = emailLower.match(/^vedas(\d+)@tecfag\.com\.br$/);
            if (vedasTypo) {
                emailLower = `vendas${vedasTypo[1]}@tecfag.com.br`;
            }
            if (emailLower === 'vendas6@tecfag.com.br') {
                emailLower = 'contato@tecfag.com.br';
            }
            if (emailLower === 'operaciona@valempack.com.br') {
                emailLower = 'operacional@valempack.com.br';
            }

            if (emailLower.endsWith('@tecfag.com.br') || emailLower.endsWith('@grupo.tecfag.com.br')) {
                const isNumberedSector = /^(vendas|almoxarifado|financeiro|assistencia|suporte)\d+@tecfag\.com\.br$/.test(emailLower);
                if (validTecfagSet.has(emailLower) || isNumberedSector) {
                    addEmailList(emailLower);
                    continue;
                }

                const localPart = emailLower.split('@')[0];
                const displayBeforeAngle = angleMatch ? part.slice(0, part.indexOf('<')).trim() : '';
                const corrected = (displayBeforeAngle && resolvePersonNameToTecfagEmail(displayBeforeAngle, cardSellers, allSellers, project))
                    || resolvePersonNameToTecfagEmail(localPart, cardSellers, allSellers, project);

                if (corrected) {
                    addEmailList(corrected);
                } else {
                    addEmailList(emailLower);
                }
            } else {
                addEmailList(rawEmailMatch.trim());
            }
        } else {
            // Ignora placeholders entre colchetes como "[inserir e-mail do cliente]"
            if (/\[.*\]/.test(part)) continue;
            const resolvedByName = resolvePersonNameToTecfagEmail(part, cardSellers, allSellers, project);
            if (resolvedByName) {
                addEmailList(resolvedByName);
            }
        }
    }

    return resolvedEmails.join(', ');
}

function parseAndNormalizeCopilotEmailSuggestion(fullText, fallbackTo, fallbackSubject, cardSellers, allSellers, project) {
    if (!fullText || !fullText.includes('===EMAIL_SUGGESTION_START===')) {
        return { suggestedEmail: null, normalizedText: fullText };
    }

    const startTag = '===EMAIL_SUGGESTION_START===';
    const endTag = '===EMAIL_SUGGESTION_END===';
    const startIdx = fullText.indexOf(startTag) + startTag.length;
    const endIdx = fullText.includes(endTag) ? fullText.indexOf(endTag) : fullText.length;
    const emailBlock = fullText.substring(startIdx, endIdx).trim();

    const toMatch = emailBlock.match(/^\s*\*{0,2}PARA\*{0,2}:\*{0,2}\s*(.*)$/im);
    const ccMatch = emailBlock.match(/^\s*\*{0,2}(?:CC|C[ÓO]PIA)\*{0,2}:\*{0,2}\s*(.*)$/im);
    const subjectMatch = emailBlock.match(/^\s*\*{0,2}ASSUNTO\*{0,2}:\*{0,2}\s*(.*)$/im);
    const bodyMatch = emailBlock.match(/^\s*\*{0,2}CORPO\*{0,2}:\*{0,2}\s*([\s\S]*)$/im);

    const rawTo = toMatch ? toMatch[1].replace(/\*+$/g, '').trim() : '';
    const rawCc = ccMatch ? ccMatch[1].replace(/\*+$/g, '').trim() : '';
    const rawSubj = subjectMatch ? subjectMatch[1].replace(/\*+$/g, '').trim() : '';

    const normalizedTo = normalizeCopilotRecipientField(rawTo, cardSellers, allSellers, project)
        || (fallbackTo ? (normalizeCopilotRecipientField(fallbackTo, cardSellers, allSellers, project) || fallbackTo) : '');
    const normalizedCc = normalizeCopilotRecipientField(rawCc, cardSellers, allSellers, project);

    const suggestedEmail = {
        to: normalizedTo,
        cc: normalizedCc,
        subject: rawSubj || fallbackSubject,
        body: bodyMatch ? bodyMatch[1].trim() : emailBlock
    };

    let updatedBlock = emailBlock;
    if (toMatch && normalizedTo) {
        updatedBlock = updatedBlock.replace(/^\s*\*{0,2}PARA\*{0,2}:\*{0,2}\s*.*$/im, `PARA: ${normalizedTo}`);
    }
    if (ccMatch) {
        updatedBlock = updatedBlock.replace(/^\s*\*{0,2}(?:CC|C[ÓO]PIA)\*{0,2}:\*{0,2}\s*.*$/im, `CC: ${normalizedCc}`);
    }
    const normalizedText = fullText.substring(0, startIdx) + '\n' + updatedBlock + '\n' + (fullText.includes(endTag) ? fullText.substring(endIdx) : endTag);

    return { suggestedEmail, normalizedText };
}

// GET /api/projects/:code/communications - Lista histórico de chat e e-mails do projeto
app.get('/api/projects/:code/communications', authenticateToken, async (req, res) => {
    try {
        await ensureCommunicationsTable();
        const { code } = req.params;
        const [rows, project] = await Promise.all([
            dbAll('SELECT * FROM project_communications WHERE project_code = ? ORDER BY id ASC', [code]),
            dbGet('SELECT * FROM projects WHERE code = ?', [code])
        ]);

        if (rows && rows.length > 0 && project) {
            const { allSellers, cardSellers } = await getCopilotTeamAndSellersContext(project, { includeSupplier: false });
            for (const r of rows) {
                if (r.metadata) {
                    try {
                        const meta = JSON.parse(r.metadata);
                        if (meta && meta.suggestedEmail) {
                            if (!meta.suggestedEmail.cc && r.message && r.message.includes('===EMAIL_SUGGESTION_START===')) {
                                const reparsed = parseAndNormalizeCopilotEmailSuggestion(r.message, '', meta.suggestedEmail.subject, cardSellers, allSellers, project);
                                if (reparsed.suggestedEmail && reparsed.suggestedEmail.cc) {
                                    meta.suggestedEmail.cc = reparsed.suggestedEmail.cc;
                                }
                            }
                            const fixedTo = normalizeCopilotRecipientField(meta.suggestedEmail.to, cardSellers, allSellers, project);
                            const fixedCc = normalizeCopilotRecipientField(meta.suggestedEmail.cc, cardSellers, allSellers, project);
                            meta.suggestedEmail.to = fixedTo;
                            if (meta.suggestedEmail.cc !== undefined) {
                                meta.suggestedEmail.cc = fixedCc;
                            }
                            r.metadata = JSON.stringify(meta);
                        }
                    } catch (e) {}
                }
            }
        }

        res.json(rows);
    } catch (err) {
        console.error('[PROJECT COMM ERROR]', err);
        res.status(500).json({ error: 'Erro ao carregar histórico de comunicações.' });
    }
});

// POST /api/projects/:code/copilot-chat - Interage com Gemini IA com hiper-contexto do projeto e suporte multimodal (fotos/documentos)
app.post('/api/projects/:code/copilot-chat', authenticateToken, upload.array('files', 5), async (req, res) => {
    try {
        await ensureCommunicationsTable();
        const { code } = req.params;
        const message = (req.body.message || '').trim();
        const uploadedFiles = req.files || [];

        if (!message && uploadedFiles.length === 0) {
            return res.status(400).json({ error: 'Nenhuma mensagem ou arquivo enviado.' });
        }

        const geminiKey = process.env.GEMINI_API_KEY;
        if (!geminiKey) {
            return res.status(500).json({ error: 'Chave GEMINI_API_KEY não configurada no servidor.' });
        }

        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }

        const username = (req.user && (req.user.name || req.user.username)) ? (req.user.name || req.user.username) : 'Usuário';

        // Montar descrição da mensagem salva no histórico
        let savedMessage = message;
        if (uploadedFiles.length > 0) {
            const filesListDesc = uploadedFiles.map(f => `[Arquivo: ${f.originalname}]`).join(' ');
            savedMessage = savedMessage ? `${savedMessage}\n\n📎 ${filesListDesc}` : `📎 ${filesListDesc}`;
        }

        // Salvar pergunta do usuário no mural de comunicações
        await dbRun(
            'INSERT INTO project_communications (project_code, type, role, sender, message) VALUES (?, ?, ?, ?, ?)',
            [code, 'ai_chat', 'user', username, savedMessage]
        );

        // Histórico recente para a IA
        const recentComm = await dbAll(
            'SELECT type, role, sender, subject, message FROM project_communications WHERE project_code = ? ORDER BY id DESC LIMIT 12',
            [code]
        );
        recentComm.reverse();

        let specsParsed = {};
        try { specsParsed = project.setup_specs ? JSON.parse(project.setup_specs) : {}; } catch (e) {}

        let machinesList = [];
        try { machinesList = project.machines ? JSON.parse(project.machines) : []; } catch (e) {}

        const { allSellers, activeSellers, cardSellers, supplierInfo } = await getCopilotTeamAndSellersContext(project, { includeSupplier: true });
        const cardSellersDesc = cardSellers.length > 0
            ? cardSellers.map(s => `${s.name} (${s.email})`).join(', ')
            : 'Nenhum vendedor vinculado diretamente neste card';
        const sellersDirectoryLines = activeSellers
            .map(s => `  • ${s.name} [${s.role_label || 'Vendedor(a)'}]: ${s.email}`)
            .join('\n');
        const supplierContactLine = supplierInfo
            ? `${supplierInfo.contact_person ? supplierInfo.contact_person + ' ' : ''}${supplierInfo.contact_email ? '<' + supplierInfo.contact_email + '>' : ''}`.trim()
            : 'Não cadastrado';

        const projectContext = `
DADOS DO PROJETO TECFAG:
- Código do Projeto: ${project.code}
- Nome do Projeto: ${project.project_name || '-'}
- Cliente: ${project.client || '-'} (Contato do Cliente: ${project.contact || '-'}, E-mail do Cliente: ${project.contact_email || '-'}, Tel: ${project.contact_phone || '-'})
- SKU / Modelo Principal: ${project.sku || '-'}
- Máquinas Vinculadas: ${machinesList.map(m => m.sku + ' (' + (m.serial || 'S/N') + ')').join(', ') || project.sku || '-'}
- Fase Atual no Funil MRP: Fase ${project.fase}
- Origem do Equipamento: ${project.equipment_origin || 'Importação'}
- Diagnóstico Técnico / Resumo: ${project.diagnostico || '-'}
- Especificações Técnicas de Setup: ${JSON.stringify(specsParsed)}

EQUIPE TECFAG VINCULADA A ESTE PROJETO (USE SEMPRE ESTES E-MAILS OFICIAIS):
- Vendedor(es) Responsável(is) por este Processo / Card: ${cardSellersDesc}
- Gerente de Projetos / Engenharia (${project.pm || 'Fernando'}): projetos@grupo.tecfag.com.br
- Diretoria (Gilson Donato): gilson@tecfag.com.br
- Gerente Comercial (Vinicius Vidotti): vendas9@tecfag.com.br
- Técnico Responsável: ${project.tech || '-'}

DIRETÓRIO OFICIAL DE E-MAILS INTERNOS TECFAG (CONSULTA OBRIGATÓRIA):
${sellersDirectoryLines}
  • Fernando [Gerente de Projetos / Engenharia]: projetos@grupo.tecfag.com.br
  • Gilson Donato [Diretoria]: gilson@tecfag.com.br
  • Patrícia [Atendimento / Segregados / Estoque]: contato@tecfag.com.br
  • Márcio Floriano [Líder de Estoque / Almoxarifado]: almoxarifado2@tecfag.com.br
  • Jhenifer [Administrativo / Compras]: adm@tecfag.com.br
  • Heilio [Assistência Técnica]: assistencia6@tecfag.com.br
  • Tarcísio [Suporte Técnico]: suporte2@tecfag.com.br

DADOS DE IMPORTAÇÃO & FORNECEDOR INTERNACIONAL (COMEX):
- Fornecedor Internacional (Fabricante): ${project.import_supplier || 'A definir'}
- Contato / E-mail do Fornecedor Internacional: ${supplierContactLine}
- Nº da Proforma Invoice: ${project.import_invoice_number || 'A emitir'}
- Data da Invoice: ${project.import_invoice_date || '-'}
- Moeda: ${project.import_currency || 'USD'}
- Valor Total FOB: ${project.import_total_fob_value ? (project.import_currency || 'USD') + ' ' + project.import_total_fob_value : 'Não informado'}
- Etapa de Importação: ${project.import_stage || 'PO_EMITIDA'}
- Container: ${project.import_container_id || '-'}
- Navio: ${project.import_vessel_name || '-'}
- Observações de Importação: ${project.import_notes || '-'}
`;

        const systemInstruction = `Você é o Copilot de Engenharia, Compras Internacionais e Importação da Tecfag Máquinas.
Você auxilia o diretor Gilson e a equipe da Tecfag a gerenciar projetos industriais, analisar desenhos técnicos, fotos de frascos/máquinas, tirar dúvidas técnicas sobre máquinas (seladoras, envasadoras, datadores, enfardadeiras, termosseladoras, rotuladoras, etc.) e comunicar-se com a equipe comercial/engenharia, fornecedores na China e clientes no Brasil.

Você tem acesso irrestrito ao contexto COMPLETO deste projeto:
${projectContext}

DIRETRIZES DE RESPOSTA:
1. Responda de forma ágil, clara, técnica e profissional. Se o usuário enviou imagens ou arquivos PDF, analise visualmente e tecnicamente os formatos, dimensões, rótulos, esteiras, detalhes de construção e peças que aparecem neles.
2. Quando o usuário pedir para redigir um e-mail (para o vendedor deste processo, equipe interna, fornecedor ou cliente), forneça uma explicação breve e em seguida forneça o e-mail formatado EXATAMENTE assim para que o botão de 1 clique preencha Para, Cc, Assunto e Corpo automaticamente:
===EMAIL_SUGGESTION_START===
PARA: [apenas o(s) endereço(s) de e-mail principal(is) separado(s) por vírgula]
CC: [apenas o(s) endereço(s) de e-mail em cópia separado(s) por vírgula quando solicitado pelo usuário, ou deixe vazio]
ASSUNTO: [Assunto do e-mail incluindo [${project.code}]]
CORPO:
[Texto completo do e-mail. Se for para fornecedor estrangeiro/China, redija em INGLÊS formal e polido. Se for para vendedor, equipe Tecfag ou cliente nacional, redija em Português.]
===EMAIL_SUGGESTION_END===
3. REGRA CRÍTICA DE E-MAILS INTERNOS TECFAG: Os vendedores da Tecfag utilizam caixas numeradas (ex: Adriano Ordonho = vendas20@tecfag.com.br, Diana = vendas14@tecfag.com.br) e o Fernando utiliza projetos@grupo.tecfag.com.br. NUNCA invente ou deduza e-mails no formato nome@tecfag.com.br (como adriano@tecfag.com.br ou fernando@tecfag.com.br). Se o usuário pedir para enviar ao "vendedor deste processo", use SEMPRE o e-mail exato listado em "Vendedor(es) Responsável(is) por este Processo / Card". Se pedir cópia para alguém (ex: Fernando), preencha na linha CC com o e-mail oficial do diretório acima. Se o destinatário for o cliente e não houver e-mail cadastrado, deixe PARA em branco para preenchimento manual.
4. REGRA DE CONFIDENCIALIDADE COMERCIAL: Quando redigir e-mails destinados ao CLIENTE FINAL (ou minutas que o vendedor encaminhará ao cliente), NUNCA mencione nome de fabricante/fornecedor internacional, número de Invoice/PO internacional ou valores FOB de importação — cite apenas a Tecfag e o código/nome do projeto. Utilize dados de fabricante, Invoice e FOB apenas em comunicações de Comex, agentes de carga ou diretamente com o fornecedor internacional.
5. Se não envolver e-mail, responda diretamente em português de forma concisa e útil.`;

        const contents = [];
        for (const comm of recentComm) {
            if (comm.type === 'ai_chat') {
                contents.push({
                    role: comm.role === 'user' ? 'user' : 'model',
                    parts: [{ text: comm.message }]
                });
            } else if (comm.type === 'email_sent') {
                contents.push({
                    role: 'user',
                    parts: [{ text: `[E-MAIL ENVIADO ANTERIORMENTE]\nAssunto: ${comm.subject || ''}\nPara: ${comm.recipient || ''}\nCorpo:\n${comm.message}` }]
                });
            }
        }

        // Montar a mensagem atual com suporte a partes multimodais (Inline Data Base64)
        const currentParts = [];
        if (message) {
            currentParts.push({ text: message });
        } else {
            currentParts.push({ text: 'Por favor, analise as imagens/documentos anexados com base nas necessidades deste projeto industrial.' });
        }

        for (const file of uploadedFiles) {
            try {
                const fileData = fs.readFileSync(file.path);
                const base64Data = fileData.toString('base64');
                const mimeType = file.mimetype || 'application/octet-stream';
                
                // Formatos aceitos nativamente pelo Gemini: imagens e PDFs
                if (mimeType.startsWith('image/') || mimeType === 'application/pdf') {
                    currentParts.push({
                        inlineData: {
                            mimeType: mimeType,
                            data: base64Data
                        }
                    });
                }
            } catch (err) {
                console.warn('[COPILOT MULTIMODAL READ ERROR]:', err.message);
            }
        }

        // Substituir ou anexar como última interação do usuário
        contents.push({
            role: 'user',
            parts: currentParts
        });

        const requestBody = {
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: contents,
            generationConfig: { temperature: 0.4, maxOutputTokens: 2048 }
        };

        const candidateModels = [
            process.env.GEMINI_MODEL,
            'gemini-flash-latest',
            'gemini-2.5-flash',
            'gemini-2.0-flash',
            'gemini-1.5-flash-latest',
            'gemini-pro'
        ].filter(Boolean);

        let replyText = '';
        let lastError = null;

        for (const modelName of candidateModels) {
            try {
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${geminiKey}`;
                const geminiRes = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(requestBody)
                });

                const geminiData = await geminiRes.json();
                if (geminiRes.ok && geminiData.candidates && geminiData.candidates[0] && geminiData.candidates[0].content) {
                    replyText = geminiData.candidates[0].content.parts.map(p => p.text).join('\n');
                    if (replyText) {
                        console.log(`[COPILOT] Resposta gerada com sucesso via modelo: ${modelName}`);
                        break;
                    }
                } else {
                    lastError = geminiData.error ? geminiData.error.message : `HTTP ${geminiRes.status}`;
                    console.warn(`[COPILOT MODEL ${modelName} FAILED]`, lastError);
                }
            } catch (err) {
                lastError = err.message;
                console.warn(`[COPILOT MODEL ${modelName} EXCEPTION]`, err.message);
            }
        }

        if (!replyText) {
            return res.status(500).json({ error: 'Erro no Copilot: ' + (lastError || 'Nenhum modelo do Gemini respondeu.') });
        }

        let suggestedEmail = null;
        if (replyText.includes('===EMAIL_SUGGESTION_START===')) {
            const defaultSubjFallback = `Order Specs Inquiry - ${project.sku || 'Machine'} [${project.code}]`;
            const parsed = parseAndNormalizeCopilotEmailSuggestion(
                replyText,
                '',
                defaultSubjFallback,
                cardSellers,
                allSellers,
                project
            );
            suggestedEmail = parsed.suggestedEmail;
            if (parsed.normalizedText) {
                replyText = parsed.normalizedText;
            }
        }

        await dbRun(
            'INSERT INTO project_communications (project_code, type, role, sender, message, metadata) VALUES (?, ?, ?, ?, ?, ?)',
            [code, 'ai_chat', 'model', 'Gemini Copilot', replyText, suggestedEmail ? JSON.stringify({ suggestedEmail }) : null]
        );

        res.json({
            reply: replyText,
            suggestedEmail
        });

    } catch (err) {
        console.error('[COPILOT CHAT ERROR]', err);
        res.status(500).json({ error: 'Erro no Copilot: ' + err.message });
    }
});

// POST /api/projects/:code/send-email - Envia e-mail oficial via SMTP com Reply-To no usuário
// POST /api/projects/:code/inbound-email - Registra resposta de e-mail recebida e aciona análise imediata da IA
app.post('/api/projects/:code/inbound-email', authenticateToken, async (req, res) => {
    try {
        await ensureCommunicationsTable();
        const { code } = req.params;
        const { sender, subject, message } = req.body;

        if (!message || !message.trim()) {
            return res.status(400).json({ error: 'Conteúdo da resposta é obrigatório.' });
        }

        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) return res.status(404).json({ error: 'Projeto não encontrado.' });

        const { allSellers, activeSellers, cardSellers } = await getCopilotTeamAndSellersContext(project);
        const cardSellersDesc = cardSellers.length > 0
            ? cardSellers.map(s => `${s.name} (${s.email})`).join(', ')
            : 'Nenhum vendedor vinculado diretamente neste card';
        const sellersDirectoryLines = activeSellers
            .map(s => `  • ${s.name}: ${s.email}`)
            .join('\n');

        const fromSender = sender && sender.trim() ? sender.trim() : (project.import_supplier || project.contact_email || 'Fornecedor / Cliente');
        const emailSubject = subject && subject.trim() ? subject.trim() : `Re: Order Inquiry [${code}]`;

        // 1. Salva a resposta do fornecedor/cliente no histórico
        await dbRun(
            'INSERT INTO project_communications (project_code, type, role, sender, subject, message) VALUES (?, ?, ?, ?, ?, ?)',
            [code, 'email_received', 'user', fromSender, emailSubject, message.trim()]
        );

        // 2. Aciona o Gemini para resumir a resposta e sugerir ações de imediato
        let aiAnalysis = '';
        const geminiKey = process.env.GEMINI_API_KEY;
        if (geminiKey) {
            try {
                const systemPrompt = `Você é o Copilot de Comércio Exterior e Engenharia da Tecfag Máquinas.
O usuário acabou de colar uma resposta recebida por e-mail sobre o projeto ${code} (Cliente: ${project.client}, Máquina/SKU: ${project.sku}).
Vendedor(es) Responsável(is) por este Processo: ${cardSellersDesc}
Engenharia / Projetos (Fernando): projetos@grupo.tecfag.com.br | Diretoria (Gilson): gilson@tecfag.com.br
Diretório de Vendedores Tecfag (NUNCA invente nome@tecfag.com.br):
${sellersDirectoryLines}

REMETENTE DA RESPOSTA: ${fromSender}
ASSUNTO: ${emailSubject}
TEXTO DA RESPOSTA:
"""
${message.trim()}
"""

Sua missão:
1. Faça um resumo claro e objetivo em 2 a 3 tópicos do que o fornecedor/cliente respondeu (preços FOB, prazos de envio/produção, voltagem 220V, peças sobressalentes).
2. Aponte se há divergências, pendências ou ações que a Tecfag precisa tomar.
3. Se couber resposta da Tecfag, forneça a minuta em inglês (se for fornecedor estrangeiro) ou português (se nacional) formatada com ===EMAIL_SUGGESTION_START=== (contendo PARA:, CC:, ASSUNTO: e CORPO:) e ===EMAIL_SUGGESTION_END===.`;

                const requestBody = {
                    contents: [{ role: 'user', parts: [{ text: systemPrompt }] }],
                    generationConfig: { temperature: 0.3, maxOutputTokens: 1500 }
                };

                const candidateModels = [
                    process.env.GEMINI_MODEL,
                    'gemini-flash-latest',
                    'gemini-2.0-flash',
                    'gemini-1.5-flash-latest'
                ].filter(Boolean);

                for (const mName of candidateModels) {
                    try {
                        const url = `https://generativelanguage.googleapis.com/v1beta/models/${mName}:generateContent?key=${geminiKey}`;
                        const gRes = await fetch(url, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(requestBody)
                        });
                        const gData = await gRes.json();
                        if (gRes.ok && gData.candidates && gData.candidates[0] && gData.candidates[0].content) {
                            aiAnalysis = gData.candidates[0].content.parts.map(p => p.text).join('\n');
                            if (aiAnalysis) break;
                        }
                    } catch(e) {}
                }

                if (aiAnalysis) {
                    let suggestedEmail = null;
                    if (aiAnalysis.includes('===EMAIL_SUGGESTION_START===')) {
                        const parsedInbound = parseAndNormalizeCopilotEmailSuggestion(
                            aiAnalysis,
                            fromSender && fromSender.includes('@') ? fromSender : '',
                            `Re: ${emailSubject}`,
                            cardSellers,
                            allSellers,
                            project
                        );
                        suggestedEmail = parsedInbound.suggestedEmail;
                        if (parsedInbound.normalizedText) {
                            aiAnalysis = parsedInbound.normalizedText;
                        }
                    }

                    await dbRun(
                        'INSERT INTO project_communications (project_code, type, role, sender, message, metadata) VALUES (?, ?, ?, ?, ?, ?)',
                        [code, 'ai_chat', 'model', 'Gemini Copilot', `📥 **ANÁLISE AUTOMÁTICA DA RESPOSTA RECEBIDA:**\n\n${aiAnalysis}`, suggestedEmail ? JSON.stringify({ suggestedEmail }) : null]
                    );
                }
            } catch(aiErr) {
                console.warn('[INBOUND AI ANALYSIS ERROR]', aiErr);
            }
        }

        res.json({
            success: true,
            message: 'Resposta registrada com sucesso e analisada pela IA!',
            aiAnalysis
        });
    } catch (err) {
        console.error('[INBOUND EMAIL ERROR]', err);
        res.status(500).json({ error: 'Erro ao registrar resposta: ' + err.message });
    }
});

function escapeHtml(text) {
    if (!text) return '';
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Converte o corpo do e-mail digitado no Copilot em HTML compatível com 100% dos clientes,
 * incluindo Microsoft Outlook Desktop (Word MSO), Gmail, Apple Mail e Webmails corporativos.
 * Substitui o frágil CSS white-space: pre-wrap por tags HTML estruturadas e seguras.
 */
function formatEmailBodyHtml(rawBody) {
    if (!rawBody || typeof rawBody !== 'string') return '';

    const lines = rawBody.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const htmlLines = [];

    // Divisores visuais (linhas de traços, sublinhados, barras duplas ou caracteres box-drawing como ━)
    const separatorRegex = /^[\u2500-\u257F\-=_\.]{3,}$/;
    // Cabeçalhos de seção (ex: "1. DADOS PRINCIPAIS DO EMBARQUE")
    const sectionHeaderRegex = /^\s*([0-9]+\.)\s+([A-ZÀ-Ú0-9\s&/()_\-\.,:]{4,})$/;
    // Marcador de lista (bullet: •, -, *)
    const bulletRegex = /^\s*[•\*\-]\s+(.+)$/;
    // Item de sublista numerada (ex: "1. Frete Marítimo...", "  1. MP60...")
    const numberedItemRegex = /^\s*([0-9]+[\.\)])\s+(.+)$/;

    let consecutiveEmpty = 0;

    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const line = rawLine.trim();

        // Linha em branco -> espaçamento vertical com controle de altura exato para Outlook
        if (!line) {
            consecutiveEmpty++;
            if (consecutiveEmpty <= 1) {
                htmlLines.push('<div style="height: 10px; font-size: 10px; line-height: 10px; mso-line-height-rule: exactly;">&nbsp;</div>');
            }
            continue;
        }
        consecutiveEmpty = 0;

        // Divisor visual (ex: ━━━━━━━━━ ou -----------)
        if (separatorRegex.test(line)) {
            htmlLines.push('<div style="border-top: 1px solid #cbd5e1; margin: 12px 0 10px 0; font-size: 1px; line-height: 1px; mso-line-height-rule: exactly;">&nbsp;</div>');
            continue;
        }

        // Título de Seção (ex: "1. DADOS PRINCIPAIS DO EMBARQUE")
        const sectionMatch = line.match(sectionHeaderRegex);
        if (sectionMatch && sectionMatch[2] && sectionMatch[2].length > 3 && sectionMatch[2] === sectionMatch[2].toUpperCase()) {
            const num = escapeHtml(sectionMatch[1]);
            const title = escapeHtml(sectionMatch[2]);
            htmlLines.push(
                `<div style="font-family: Arial, Helvetica, sans-serif; font-size: 13.5px; font-weight: bold; color: #0f172a; margin-top: 14px; margin-bottom: 6px; letter-spacing: 0.3px;">` +
                `<span style="color: #0284c7; margin-right: 4px;">${num}</span> ${title}` +
                `</div>`
            );
            continue;
        }

        // Bullet point (•, -, *)
        const bulletMatch = line.match(bulletRegex);
        if (bulletMatch) {
            const content = bulletMatch[1];
            const colonIdx = content.indexOf(':');
            let formattedContent = '';
            if (colonIdx > 0 && colonIdx < 55) {
                const label = escapeHtml(content.substring(0, colonIdx));
                const value = escapeHtml(content.substring(colonIdx + 1));
                formattedContent = `<strong>${label}:</strong>${value}`;
            } else {
                formattedContent = escapeHtml(content);
            }

            htmlLines.push(
                `<div style="font-family: Arial, Helvetica, sans-serif; font-size: 13px; color: #334155; line-height: 1.6; margin-bottom: 4px; padding-left: 20px; text-indent: -20px;">` +
                `<span style="color: #0284c7; font-weight: bold; font-size: 14px; margin-right: 6px; mso-special-format: bullet;">&bull;</span>` +
                `${formattedContent}` +
                `</div>`
            );
            continue;
        }

        // Item de sublista numerada
        const numMatch = line.match(numberedItemRegex);
        if (numMatch) {
            const numPrefix = escapeHtml(numMatch[1]);
            const rest = escapeHtml(numMatch[2]);
            htmlLines.push(
                `<div style="font-family: Arial, Helvetica, sans-serif; font-size: 13px; color: #334155; line-height: 1.6; margin-bottom: 4px; padding-left: 22px; text-indent: -22px;">` +
                `<strong style="color: #0f172a;">${numPrefix}</strong> ${rest}` +
                `</div>`
            );
            continue;
        }

        // Linha de texto comum
        const escapedLine = escapeHtml(line);
        htmlLines.push(`<div style="font-family: Arial, Helvetica, sans-serif; font-size: 13.5px; color: #1e293b; line-height: 1.6; margin-bottom: 4px;">${escapedLine}</div>`);
    }

    return htmlLines.join('\n');
}

app.post('/api/projects/:code/send-email', authenticateToken, upload.fields([
    { name: 'packing_list_file', maxCount: 1 },
    { name: 'extra_files', maxCount: 10 }
]), async (req, res) => {
    try {
        await ensureCommunicationsTable();
        const { code } = req.params;
        const { to, cc, subject, body, attach_invoice, attach_packing_list } = req.body;

        if (!to || !to.trim() || !subject || !subject.trim() || !body || !body.trim()) {
            return res.status(400).json({ error: 'Destinatário (Para), Assunto e Mensagem são obrigatórios.' });
        }

        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) {
            return res.status(404).json({ error: 'Projeto não encontrado.' });
        }

        const userSender = req.user ? (req.user.name || req.user.username) : 'Gilson Donato';
        const userEmail = (req.user && req.user.email) ? req.user.email : 'gilson@tecfag.com.br';

        let finalSubject = subject.trim();
        if (!finalSubject.includes(code)) {
            finalSubject = `${finalSubject} [${code}]`;
        }

        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT) || 587,
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            },
            tls: {
                rejectUnauthorized: false
            }
        });

        const signaturePath = path.join(__dirname, 'media', 'email_signature_tecfag.png');
        const hasSignatureImg = fs.existsSync(signaturePath);

        const mailAttachments = [];
        if (hasSignatureImg) {
            mailAttachments.push({
                filename: 'assinatura_tecfag.png',
                path: signaturePath,
                cid: 'tecfag_signature_banner'
            });
        }

        const missingAttachments = [];

        // Anexar Invoice vinculada ao projeto se solicitado
        if (attach_invoice === 'true' || attach_invoice === true) {
            try {
                const invAttach = await dbGet('SELECT * FROM attachments WHERE projectCode = ? AND (phase = "proforma" OR phase = "invoice" OR fileName LIKE "%invoice%" OR fileName LIKE "%proforma%") ORDER BY id DESC LIMIT 1', [code]);
                if (invAttach && invAttach.filePath) {
                    const fullInvPath = getAbsoluteUploadPath(invAttach.filePath);
                    if (fs.existsSync(fullInvPath)) {
                        mailAttachments.push({
                            filename: invAttach.fileName || `Invoice_${code}.pdf`,
                            path: fullInvPath
                        });
                    } else {
                        missingAttachments.push(invAttach.fileName || 'Invoice');
                    }
                }
            } catch (invErr) {
                console.warn('[ATTACH INVOICE EMAIL ERR]', invErr.message);
            }
        }

        // Anexar Packing List novo (se enviado no formulário) e salvar no projeto
        if (req.files && req.files['packing_list_file'] && req.files['packing_list_file'][0]) {
            const plFile = req.files['packing_list_file'][0];
            mailAttachments.push({
                filename: plFile.originalname,
                path: plFile.path
            });
            try {
                const relPath = 'uploads/' + plFile.filename;
                await dbRun(`INSERT INTO attachments (
                    projectCode, phase, fileName, fileType, filePath, dateAdded
                ) VALUES (?, 'packing_list', ?, ?, ?, ?)`, [
                    code, plFile.originalname, plFile.mimetype, relPath, new Date().toISOString()
                ]);
                await recordAuditLog(code, userSender, `Anexou Packing List oficial ("${plFile.originalname}") via e-mail de cotação de frete.`);
            } catch (dbErr) {
                console.warn('[ATTACH PACKING LIST ERR]', dbErr.message);
            }
        } else if (attach_packing_list === 'true' || attach_packing_list === true) {
            // Se já existia um packing list previamente salvo no projeto
            try {
                const plAttach = await dbGet('SELECT * FROM attachments WHERE projectCode = ? AND (phase = "packing_list" OR fileName LIKE "%packing%" OR fileName LIKE "%romaneio%") ORDER BY id DESC LIMIT 1', [code]);
                if (plAttach && plAttach.filePath) {
                    const fullPlPath = getAbsoluteUploadPath(plAttach.filePath);
                    if (fs.existsSync(fullPlPath)) {
                        mailAttachments.push({
                            filename: plAttach.fileName || `Packing_List_${code}.pdf`,
                            path: fullPlPath
                        });
                    } else {
                        missingAttachments.push(plAttach.fileName || 'Packing List');
                    }
                }
            } catch (plErr) {
                console.warn('[ATTACH PREV PL ERR]', plErr.message);
            }
        }

        // Outros arquivos extras enviados diretamente do computador
        if (req.files && req.files['extra_files']) {
            for (const f of req.files['extra_files']) {
                mailAttachments.push({
                    filename: f.originalname,
                    path: f.path
                });
                try {
                    const relPath = 'uploads/' + f.filename;
                    await dbRun(`INSERT INTO attachments (
                        projectCode, phase, fileName, fileType, filePath, dateAdded
                    ) VALUES (?, 'email_anexo', ?, ?, ?, ?)`, [
                        code, f.originalname, f.mimetype, relPath, new Date().toISOString()
                    ]);
                } catch(dbAttErr) {
                    console.warn('[SAVE EXTRA FILE ERR]', dbAttErr.message);
                }
            }
        }

        // Anexar documentos salvos previamente no projeto selecionados pelo usuário
        if (req.body.selected_project_attachment_ids) {
            try {
                let ids = req.body.selected_project_attachment_ids;
                if (typeof ids === 'string') {
                    try { ids = JSON.parse(ids); } catch(e) { ids = ids.split(',').map(s => s.trim()); }
                }
                if (Array.isArray(ids) && ids.length > 0) {
                    for (const id of ids) {
                        const att = await dbGet('SELECT * FROM attachments WHERE id = ? AND projectCode = ?', [id, code]);
                        if (att && att.filePath) {
                            const fullAttPath = getAbsoluteUploadPath(att.filePath);
                            if (fs.existsSync(fullAttPath)) {
                                if (!mailAttachments.some(a => a.path === fullAttPath)) {
                                    mailAttachments.push({
                                        filename: att.fileName || `Documento_${id}.pdf`,
                                        path: fullAttPath
                                    });
                                }
                            } else {
                                missingAttachments.push(att.fileName || `Documento #${id}`);
                            }
                        }
                    }
                }
            } catch(attErr) {
                console.warn('[ATTACH PROJECT ATTACHMENTS ERR]', attErr.message);
            }
        }

        const attachedFilesNames = mailAttachments.filter(a => !a.cid).map(a => a.filename).join(', ');

        const formattedBodyHtml = formatEmailBodyHtml(body.trim());

        const finalTo = fixEmailSpellingTyposOnly(to) || to.trim();
        const finalCc = cc && cc.trim()
            ? (fixEmailSpellingTyposOnly(cc) || cc.trim())
            : undefined;

        const mailOptions = {
            from: process.env.EMAIL_FROM || `"Tecfag MRP" <${process.env.SMTP_USER}>`,
            replyTo: `"${userSender}" <${userEmail}>`,
            to: finalTo,
            cc: finalCc,
            subject: finalSubject,
            text: body.trim() + `\n\n` +
                `--------------------------------------------------\n` +
                `GILSON DONATO - CEO\n` +
                `E-mail: gilson@tecfag.com.br | Telefone: +55 (14) 3161-5000\n` +
                `WeChat: gilsondonato\n\n` +
                `FERNANDO - ENGENHARIA & PROJETOS\n` +
                `E-mail: projetos@grupo.tecfag.com.br | Telefone: +55 (14) 3161-5000\n` +
                `WeChat: wxid_lahb69yx86hv22\n\n` +
                `Grupo Tecfag | www.tecfag.com.br\n` +
                `Projeto: ${project.code} - ${project.client || ''}`,
            html: `<table border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; font-family: Arial, Helvetica, sans-serif; color: #1e293b;">
                <tr>
                    <td align="left" style="padding: 10px 0;">
                        <div style="font-family: Arial, Helvetica, sans-serif; font-size: 13.5px; line-height: 1.6; color: #1e293b; max-width: 680px;">
                            ${formattedBodyHtml}
                            
                            <div style="margin-top: 25px; padding-top: 15px; border-top: 1px solid #e2e8f0;">
                                ${hasSignatureImg ? `
                                    <div style="margin-bottom: 12px;">
                                        <img src="cid:tecfag_signature_banner" alt="Grupo Tecfag - Gilson Donato & Fernando" width="650" style="max-width: 650px; width: 100%; height: auto; display: block; border: 0;" />
                                    </div>
                                ` : `
                                    <table style="font-family: Arial, sans-serif; font-size: 13px; color: #333; line-height: 1.4;">
                                        <tr>
                                            <td style="padding-bottom: 10px;">
                                                <strong style="color: #b91c1c; font-size: 14px;">GILSON DONATO</strong><br>
                                                <span style="font-weight: bold; color: #000;">CEO</span><br>
                                                ✉ E-mail: <a href="mailto:gilson@tecfag.com.br" style="color: #0284c7; text-decoration: none;">gilson@tecfag.com.br</a> | 📞 Telefone: +55 (14) 3161-5000<br>
                                                💬 WeChat: gilsondonato
                                            </td>
                                        </tr>
                                        <tr>
                                            <td style="padding-top: 5px; border-top: 1px dashed #cbd5e1;">
                                                <strong style="color: #b91c1c; font-size: 14px;">FERNANDO</strong><br>
                                                <span style="font-weight: bold; color: #000;">ENGENHARIA & PROJETOS</span><br>
                                                ✉ E-mail: <a href="mailto:projetos@grupo.tecfag.com.br" style="color: #0284c7; text-decoration: none;">projetos@grupo.tecfag.com.br</a> | 📞 Telefone: +55 (14) 3161-5000<br>
                                                💬 WeChat: wxid_lahb69yx86hv22
                                            </td>
                                        </tr>
                                    </table>
                                `}
                                <div style="font-size: 11px; color: #64748b; margin-top: 10px; line-height: 1.4; border-top: 1px solid #f1f5f9; padding-top: 6px;">
                                    <strong>Grupo Tecfag | Máquinas & Equipamentos Industriais</strong><br>
                                    Ref: Projeto <strong>${project.code}</strong> (${project.client || 'Cliente'}) | Enviado por ${userSender} (&lt;${userEmail}&gt;)
                                </div>
                            </div>
                        </div>
                    </td>
                </tr>
            </table>`,
            attachments: mailAttachments
        };

        await transporter.sendMail(mailOptions);

        let savedMessage = body.trim();
        if (attachedFilesNames) {
            savedMessage += `\n\n[📎 Documentos Anexados: ${attachedFilesNames}]`;
        }
        if (missingAttachments.length > 0) {
            savedMessage += `\n\n[⚠️ Anexos Indisponíveis no Servidor (não puderam ser disparados): ${missingAttachments.join(', ')}]`;
        }

        await dbRun(
            'INSERT INTO project_communications (project_code, type, role, sender, recipient, subject, message) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [code, 'email_sent', 'user', userEmail, finalCc ? `${finalTo} (Cc: ${finalCc})` : finalTo, finalSubject, savedMessage]
        );

        let successMessage = `E-mail enviado com sucesso para ${finalTo}${finalCc ? ` (Cc: ${finalCc})` : ''}!`;
        if (attachedFilesNames) {
            successMessage += `\n\n📎 Anexos anexados com sucesso: ${attachedFilesNames}`;
        }
        if (missingAttachments.length > 0) {
            successMessage += `\n\n⚠️ Atenção: ${missingAttachments.length} anexo(s) marcado(s) não foram encontrados no disco do servidor e NÃO foram enviados:\n• ${missingAttachments.join('\n• ')}\n\n💡 Dica: Reenvie estes arquivos no card do projeto para salvá-los no disco persistente.`;
        }

        res.json({
            success: true,
            message: successMessage,
            subject: finalSubject,
            attachments: attachedFilesNames,
            missingAttachments
        });

    } catch (err) {
        console.error('[SEND EMAIL ERROR]', err);
        res.status(500).json({ error: 'Erro ao enviar e-mail: ' + err.message });
    }
});

// POST /api/projects/:code/transfer-to-import - Transfere projeto para o pipeline de Importação & Estoque
app.post('/api/projects/:code/transfer-to-import', authenticateToken, async (req, res) => {
    const { code } = req.params;
    const { supplier_name, invoice_number, invoice_date, total_fob_value, currency, items, notes } = req.body || {};
    const user = req.user ? req.user.username : 'Sistema';

    try {
        const project = await dbGet('SELECT * FROM projects WHERE code = ?', [code]);
        if (!project) return res.status(404).json({ error: 'Projeto não encontrado.' });

        const poNumber = 'PO-' + code;
        const now = new Date().toISOString();
        let order = await dbGet('SELECT * FROM stock_orders WHERE project_code = ?', [code]);

        const totalVal = (parseFloat(total_fob_value) > 0) ? parseFloat(total_fob_value) : (parseFloat(project.import_total_fob_value) || 0);
        const finalSupplier = supplier_name || project.import_supplier || 'Fornecedor Internacional';
        const finalInvoiceNum = (invoice_number && invoice_number.trim()) ? invoice_number.trim() : ('PI-' + poNumber);
        const finalCurrency = currency || project.import_currency || 'USD';
        const finalInvoiceDate = invoice_date || project.import_invoice_date || null;

        let itemsList = Array.isArray(items) && items.length > 0 ? items : null;
        if (!itemsList && project.import_items) {
            try {
                itemsList = typeof project.import_items === 'string' ? JSON.parse(project.import_items) : project.import_items;
            } catch (e) {}
        }

        if (!order) {
            const matchedSupp = await findMatchingStockSupplier(finalSupplier);
            const resolvedSuppName = matchedSupp ? matchedSupp.name : finalSupplier;
            const effTermsType = matchedSupp
                ? (matchedSupp.project_payment_terms_type || matchedSupp.payment_terms_type || null)
                : null;
            const effTermsDesc = matchedSupp
                ? ((matchedSupp.project_payment_terms_type ? matchedSupp.project_payment_terms_desc : matchedSupp.payment_terms_desc) || getPaymentTermsDefaultDesc(effTermsType))
                : null;

            const result = await dbRun(`
                INSERT INTO stock_orders (
                    po_number, project_code, client_name, supplier_id, supplier_name, invoice_number, invoice_date,
                    currency, total_fob_value, payment_terms_type, payment_terms_desc,
                    stage, created_by, created_at, updated_at, notes, customs_regime
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PO_EMITIDA', ?, ?, ?, ?, 'EADI_BAURU')
            `, [
                poNumber, code, project.client, matchedSupp ? matchedSupp.id : null, resolvedSuppName, finalInvoiceNum, finalInvoiceDate,
                finalCurrency, totalVal, effTermsType, effTermsDesc,
                user, now, now, notes || ('Importação referente ao projeto ' + code)
            ]);

            const orderId = result.lastID;

            if (Array.isArray(itemsList) && itemsList.length > 0) {
                for (const it of itemsList) {
                    const itQty = parseFloat(it.qty_ordered) || 1;
                    const itUnit = parseFloat(it.unit_price_fob) || 0;
                    const itTotal = parseFloat(it.total_price_fob) || (itQty * itUnit);
                    await dbRun(`
                        INSERT INTO stock_order_items (
                            order_id, sku, description, ncm, qty_ordered, qty_shipped, unit_price_fob, total_price_fob, status, created_at, project_code, client_name
                        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'PENDING', ?, ?, ?)
                    `, [
                        orderId,
                        it.sku || project.sku || project.code,
                        it.description || project.project_name || 'Item de Importação',
                        it.ncm || '',
                        itQty,
                        itUnit,
                        itTotal,
                        now,
                        code,
                        project.client || null
                    ]);
                }
            } else {
                await dbRun(`
                    INSERT INTO stock_order_items (
                        order_id, sku, description, qty_ordered, qty_shipped, unit_price_fob, total_price_fob, status, created_at, project_code, client_name
                    ) VALUES (?, ?, ?, 1, 0, ?, ?, 'PENDING', ?, ?, ?)
                `, [
                    orderId, project.sku || project.code, (project.project_name || project.sku || 'Máquina') + ' (' + project.client + ')',
                    totalVal, totalVal, now, code, project.client || null
                ]);
            }

            if (totalVal > 0 && effTermsType) {
                await refreshOrderPaymentDates(orderId);
            }
        }

        // Atualiza projeto para Fase 3 (Em Importação) e SALVA os dados e itens no card do projeto!
        let chk = {};
        try { chk = project.checklist ? JSON.parse(project.checklist) : {}; } catch(e){}
        chk.proforma = true;
        chk.proforma_user = user;
        chk.proforma_date = now;

        const importItemsJson = Array.isArray(itemsList) && itemsList.length > 0
            ? JSON.stringify(itemsList)
            : (project.import_items || '[]');

        await dbRun(`
            UPDATE projects 
            SET fase = 3, 
                checklist = ?, 
                import_supplier = ?, 
                import_invoice_number = ?, 
                import_invoice_date = ?, 
                import_currency = ?, 
                import_total_fob_value = ?, 
                import_items = ?, 
                lastUpdate = ?
            WHERE code = ?
        `, [
            JSON.stringify(chk),
            finalSupplier,
            finalInvoiceNum,
            finalInvoiceDate,
            finalCurrency,
            totalVal,
            importItemsJson,
            now,
            code
        ]);

        await recordAuditLog(code, user, `Fornecedor enviou Invoice (${finalInvoiceNum}). Projeto transferido para Gestão de Importação & Estoque (Ordem ${poNumber}).`);

        res.json({ 
            success: true, 
            message: `Projeto ${code} transferido com sucesso para a Gestão de Importação & Estoque!`,
            po_number: poNumber 
        });
    } catch(err) {
        console.error('Erro ao transferir projeto para importação:', err);
        res.status(500).json({ error: 'Erro ao transferir projeto para importação: ' + err.message });
    }
});

// GET /api/supply-chain/orders - Lista todas as ordens / containers de estoque
app.get('/api/supply-chain/orders', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const { stage, supplier_id } = req.query;
        let sql = 'SELECT * FROM stock_orders WHERE 1=1';
        const params = [];

        if (stage && stage !== 'ALL') {
            sql += ' AND stage = ?';
            params.push(stage);
        }
        if (supplier_id) {
            sql += ' AND supplier_id = ?';
            params.push(supplier_id);
        }

        sql += ' ORDER BY id DESC';
        const orders = await dbAll(sql, params);

        // Obter mapa de baixas parciais do EADI
        const allClearanceItems = await dbAll(`
            SELECT ci.order_item_id, SUM(ci.qty_cleared) as total_cleared
            FROM stock_eadi_clearance_items ci
            JOIN stock_eadi_clearances c ON ci.clearance_id = c.id
            GROUP BY ci.order_item_id
        `);
        const clearedMap = {};
        allClearanceItems.forEach(r => clearedMap[r.order_item_id] = r.total_cleared || 0);

        const now = new Date();

        // Anexar itens, pagamentos e saldos EADI de cada ordem
        for (const o of orders) {
            o.items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ? ORDER BY id ASC', [o.id]);
            for (const it of o.items) {
                const admitted = it.qty_eadi_admitted > 0 ? it.qty_eadi_admitted : (it.qty_shipped > 0 ? it.qty_shipped : it.qty_ordered);
                it.qty_cleared = clearedMap[it.id] || 0;
                it.qty_eadi_balance = Math.max(0, admitted - it.qty_cleared);
            }
            o.payments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [o.id]);
            o.total_machines = o.items.reduce((sum, it) => sum + (it.qty_shipped > 0 ? it.qty_shipped : it.qty_ordered), 0);
            o.eadi_admitted = o.items.reduce((sum, it) => sum + (it.qty_eadi_admitted > 0 ? it.qty_eadi_admitted : (it.qty_shipped > 0 ? it.qty_shipped : it.qty_ordered)), 0);
            o.eadi_cleared = o.items.reduce((sum, it) => sum + (it.qty_cleared || 0), 0);
            o.eadi_balance = Math.max(0, o.eadi_admitted - o.eadi_cleared);

            // Calcular saldo FOB líquido restante no EADI sem alterar total_fob_value original da ordem
            const allItemsZeroPrice = o.items.length > 0 && o.items.every(it => !(parseFloat(it.unit_price_fob) > 0) && !(parseFloat(it.total_price_fob) > 0));
            let eadiFobSum = 0;
            if (allItemsZeroPrice && (parseFloat(o.total_fob_value) > 0) && o.eadi_admitted > 0) {
                eadiFobSum = (o.eadi_balance / o.eadi_admitted) * parseFloat(o.total_fob_value);
            } else {
                for (const it of o.items) {
                    let unitFob = parseFloat(it.unit_price_fob) || 0;
                    if (unitFob <= 0 && parseFloat(it.total_price_fob) > 0) {
                        const baseQty = it.qty_ordered > 0 ? it.qty_ordered : 1;
                        unitFob = parseFloat(it.total_price_fob) / baseQty;
                    }
                    eadiFobSum += (it.qty_eadi_balance || 0) * unitFob;
                }
            }
            o.eadi_fob_balance = Math.round(eadiFobSum * 100) / 100;

            if (o.eadi_entry_date) {
                const entryDate = new Date(o.eadi_entry_date + 'T00:00:00');
                o.days_in_eadi = Math.max(0, Math.floor((now - entryDate) / (1000 * 60 * 60 * 24)));
            } else {
                o.days_in_eadi = 0;
            }
        }

        // Carregar projetos sob encomenda em fase de importação internacional (fases 3, 4, 5 ou com contrato assinado)
        const importProjects = await dbAll(`
            SELECT * FROM projects 
            WHERE (
                    fase IN (3, 4, 5) 
                    OR ((checklist LIKE '%"contrato":true%' OR checklist LIKE '%"proforma":true%') AND (equipment_origin IS NULL OR equipment_origin != 'Pronta Entrega (Estoque Local)') AND (fase IS NULL OR fase < 6))
                  )
              AND (motivoPerda IS NULL)
        `);

        for (const p of importProjects) {
            let chk = {};
            try { chk = typeof p.checklist === 'string' ? JSON.parse(p.checklist || '{}') : (p.checklist || {}); } catch(e) {}

            // Se o usuário cancelou/desvinculou/excluiu a importação deste projeto, NUNCA exibe no Comex
            if (chk.import_order_deleted || chk.import_order_unlinked) {
                continue;
            }

            // Se o projeto está em Fase <= 2 e não possui etapa de importação explícita nem contrato assinado, não pertence ao Comex
            if ((!p.fase || p.fase <= 2) && !p.import_stage && !chk.contrato && !chk.proforma) {
                continue;
            }

            const shortCode = p.code.replace(/^PRJTEC0+/, 'PRJ');
            const matchedOrders = orders.filter(o => o.project_code === p.code || o.project_code === shortCode || o.po_number === `PO-${shortCode}` || (o.po_number && o.po_number.startsWith(`PO-${shortCode}-`)));

            if (matchedOrders.length > 0) {
                // Para ordens existentes em stock_orders, a verdade da etapa é a própria ordem (cada fornecedor tem seu estágio real)
                for (const existingOrder of matchedOrders) {
                    existingOrder.is_project = true;
                    existingOrder.client_name = p.client;
                    existingOrder.project_name = p.project_name;
                    existingOrder.project_sku = p.sku;
                    // Preserva existingOrder.stage intacto conforme o avanço real do card no Comex
                    existingOrder.pending_issue = p.pending_issue;
                    existingOrder.pending_issue_desc = p.pending_issue_desc;
                    existingOrder.pending_issue_since = p.pending_issue_since;
                    existingOrder.fase = p.fase;
                    existingOrder.checklist = p.checklist;
                    existingOrder.history = p.history;
                    if (p.import_transport_mode && !existingOrder.transport_mode) existingOrder.transport_mode = p.import_transport_mode;
                    if (p.import_courier_service && !existingOrder.courier_service) existingOrder.courier_service = p.import_courier_service;
                    if (p.import_tracking_number && !existingOrder.tracking_number) existingOrder.tracking_number = p.import_tracking_number;
                }
            } else {
                // Se não há ordens em stock_orders, gera card temporário se o projeto estiver em fase 3, 4 ou 5 OU possuir contrato/proposta assinado
                const hasContractOrImport = chk.contrato || chk.proforma || (p.fase >= 3 && p.fase <= 5);
                if (chk.import_order_deleted || chk.import_order_unlinked || !hasContractOrImport) {
                    continue;
                }

                const canonStage = computeCanonicalImportStage(p) || p.import_stage || 'PO_EMITIDA';
                const stage = canonStage;
                let daysInEadi = 0;
                if (p.import_eadi_entry_date) {
                    daysInEadi = Math.max(0, Math.floor((now - new Date(p.import_eadi_entry_date + 'T00:00:00')) / (1000 * 60 * 60 * 24)));
                }
                const fobVal = parseFloat(p.import_total_fob_value) > 0 ? parseFloat(p.import_total_fob_value) : 0;
                orders.unshift({
                    id: 'PRJ-' + p.code,
                    is_project: true,
                    project_code: p.code,
                    client_name: p.client,
                    project_name: p.project_name,
                    project_sku: p.sku,
                    stage: canonStage,
                    pending_issue: p.pending_issue,
                    pending_issue_desc: p.pending_issue_desc,
                    pending_issue_since: p.pending_issue_since,
                    fase: p.fase,
                    checklist: p.checklist,
                    history: p.history,
                    po_number: 'PO-' + p.code.replace('PRJTEC000000', 'PRJ'),
                    supplier_name: p.import_supplier || 'Fornecedor Internacional',
                    invoice_number: p.import_invoice_number || ('PI-' + p.code.replace('PRJTEC000000', 'PRJ')),
                    invoice_date: p.import_invoice_date,
                    currency: p.import_currency || 'USD',
                    total_fob_value: fobVal,
                    stage: stage,
                    container_id: p.import_container_id,
                    vessel_name: p.import_vessel_name,
                    bl_number: p.import_bl_number,
                    bl_date: p.import_bl_date,
                    etd_date: p.import_etd_date,
                    eta_port_date: p.import_eta_port_date,
                    eta_warehouse_date: p.import_eta_warehouse_date,
                    actual_arrival_date: p.import_actual_arrival_date,
                    customs_regime: p.import_customs_regime || 'IMPORTACAO_DIRETA',
                    transport_mode: p.import_transport_mode || 'MARITIMO',
                    courier_service: p.import_courier_service || null,
                    tracking_number: p.import_tracking_number || null,
                    dta_number: p.import_dta_number,
                    eadi_entry_date: p.import_eadi_entry_date,
                    eadi_da_number: p.import_eadi_da_number,
                    notes: p.import_notes || ('Projeto: ' + (p.project_name || p.sku || 'Máquina')),
                    items: [{
                        sku: p.sku || p.code,
                        description: (p.project_name || p.sku || 'Máquina Sob Encomenda') + ' (' + p.client + ')',
                        qty_ordered: 1,
                        qty_shipped: (p.fase >= 4 ? 1 : 0),
                        unit_price_fob: fobVal,
                        total_price_fob: fobVal
                    }],
                    payments: [],
                    total_machines: 1,
                    eadi_admitted: 1,
                    eadi_cleared: 0,
                    eadi_balance: 1,
                    eadi_fob_balance: fobVal,
                    days_in_eadi: daysInEadi
                });
            }
        }

        // Estatísticas Globais
        const allOrders = await dbAll('SELECT * FROM stock_orders WHERE stage != "CANCELADO"');
        const allItems = await dbAll(`
            SELECT soi.*, so.stage 
            FROM stock_order_items soi 
            JOIN stock_orders so ON soi.order_id = so.id 
            WHERE so.stage != 'CANCELADO'
        `);

        const machinesInEadi = allItems.filter(i => i.stage === 'ENTREPOSTADO_EADI').reduce((sum, i) => {
            const admitted = i.qty_eadi_admitted > 0 ? i.qty_eadi_admitted : (i.qty_shipped > 0 ? i.qty_shipped : i.qty_ordered);
            const clr = clearedMap[i.id] || 0;
            return sum + Math.max(0, admitted - clr);
        }, 0);

        const stats = {
            total_active_orders: allOrders.filter(o => o.stage !== 'DOCA_GALPAO').length,
            total_fob_pipeline: allOrders.reduce((sum, o) => sum + (o.total_fob_value || 0), 0),
            machines_in_fabrication: allItems.filter(i => i.stage === 'PO_EMITIDA' || i.stage === 'EM_FABRICACAO' || i.stage === 'PACKING_LIST_EMBARQUE').reduce((sum, i) => sum + (i.qty_ordered || 0), 0),
            machines_on_sea: allItems.filter(i => i.stage === 'NO_NAVIO').reduce((sum, i) => sum + (i.qty_shipped || i.qty_ordered || 0), 0),
            machines_at_port: allItems.filter(i => i.stage === 'NO_PORTO_DESEMBARACO').reduce((sum, i) => sum + (i.qty_shipped || i.qty_ordered || 0), 0),
            machines_in_eadi: machinesInEadi,
            machines_arrived: allItems.filter(i => i.stage === 'DOCA_GALPAO').reduce((sum, i) => sum + (i.qty_shipped || i.qty_ordered || 0), 0)
        };

        res.json({
            orders,
            stats
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao listar ordens de importação: ' + err.message });
    }
});

// GET /api/supply-chain/orders/:id - Detalhes completos de uma ordem
app.get('/api/supply-chain/orders/:id', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const orderId = req.params.id;
        const user = req.user ? req.user.username : 'Sistema';
        let order = await resolveOrMaterializeStockOrder(orderId, user);

        if (!order) {
            return res.status(404).json({ error: 'Ordem de importação não encontrada.' });
        }

        if (order.project_code) {
            const p = await dbGet('SELECT * FROM projects WHERE code = ? OR code LIKE ?', [order.project_code, `%${order.project_code}%`]);
            if (p) {
                order.is_project = true;
                order.client_name = p.client;
                order.project_name = p.project_name;
                order.project_sku = p.sku;
            }
        }

        order.items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ? ORDER BY id ASC', [order.id]);
        
        // Carregar baixas parciais do EADI desta ordem
        order.clearances = await dbAll('SELECT * FROM stock_eadi_clearances WHERE order_id = ? ORDER BY di_date DESC, id DESC', [order.id]);
        for (const cl of order.clearances) {
            cl.items = await dbAll(`
                SELECT ci.*, soi.description 
                FROM stock_eadi_clearance_items ci
                JOIN stock_order_items soi ON ci.order_item_id = soi.id
                WHERE ci.clearance_id = ?
            `, [cl.id]);
        }

        const clearedMap = {};
        for (const cl of order.clearances) {
            for (const cit of cl.items) {
                clearedMap[cit.order_item_id] = (clearedMap[cit.order_item_id] || 0) + cit.qty_cleared;
            }
        }

        for (const it of order.items) {
            const admitted = it.qty_eadi_admitted > 0 ? it.qty_eadi_admitted : (it.qty_shipped > 0 ? it.qty_shipped : it.qty_ordered);
            it.qty_cleared = clearedMap[it.id] || 0;
            it.qty_eadi_balance = Math.max(0, admitted - it.qty_cleared);
        }

        order.eadi_admitted = order.items.reduce((sum, it) => sum + (it.qty_eadi_admitted > 0 ? it.qty_eadi_admitted : (it.qty_shipped > 0 ? it.qty_shipped : it.qty_ordered)), 0);
        order.eadi_cleared = order.items.reduce((sum, it) => sum + (it.qty_cleared || 0), 0);
        order.eadi_balance = Math.max(0, order.eadi_admitted - order.eadi_cleared);

        if (order.eadi_entry_date) {
            const entryDate = new Date(order.eadi_entry_date + 'T00:00:00');
            order.days_in_eadi = Math.max(0, Math.floor((new Date() - entryDate) / (1000 * 60 * 60 * 24)));
        } else {
            order.days_in_eadi = 0;
        }

        order.payments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [order.id]);
        order.supplier = order.supplier_id ? await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [order.supplier_id]) : null;

        // Se houver itens vinculados a outros containers (origem ou destino de backorder)
        const linkedOrderIds = [
            ...order.items.map(i => i.origin_order_id).filter(Boolean),
            ...order.items.map(i => i.backorder_order_id).filter(Boolean)
        ];
        if (linkedOrderIds.length > 0) {
            const placeholders = linkedOrderIds.map(() => '?').join(',');
            order.linked_orders = await dbAll(`SELECT id, po_number, stage, container_id FROM stock_orders WHERE id IN (${placeholders})`, linkedOrderIds);
        } else {
            order.linked_orders = [];
        }

        // Carregar NF-es / DANFEs vinculadas (Multi-DANFE / Múltiplas Adições)
        order.nfes = await dbAll('SELECT * FROM stock_order_nfes WHERE order_id = ? ORDER BY id ASC', [order.id]);
        if ((!order.nfes || order.nfes.length === 0) && order.nfe_number) {
            order.nfes = [{
                id: null,
                order_id: order.id,
                nfe_number: order.nfe_number,
                nfe_series: '1',
                nfe_date: order.nfe_date,
                nfe_access_key: order.nfe_access_key,
                di_number: order.di_number,
                addition_number: '1',
                total_value: 0,
                file_path: order.nfe_file_path,
                file_name: order.nfe_file_path ? order.nfe_file_path.split('/').pop() : null
            }];
        }

        res.json(order);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao buscar detalhes da ordem: ' + err.message });
    }
});

// GET /api/supply-chain/orders/:id/logs - Histórico de auditoria e movimentações específicas deste container
app.get('/api/supply-chain/orders/:id/logs', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const orderId = req.params.id;
        const user = req.user ? req.user.username : 'Sistema';
        const order = await resolveOrMaterializeStockOrder(orderId, user);
        if (!order) {
            return res.status(404).json({ error: 'Ordem de importação não encontrada.' });
        }

        const terms = [order.po_number, order.invoice_number, order.container_id].filter(Boolean);
        let whereClauses = [];
        let params = [];
        terms.forEach(t => {
            whereClauses.push('text LIKE ?');
            params.push(`%${t}%`);
        });

        let orderLogs = [];
        if (whereClauses.length > 0) {
            orderLogs = await dbAll(`SELECT * FROM logs WHERE ${whereClauses.join(' OR ')} ORDER BY id DESC`, params);
        }

        let projectAudit = [];
        if (order.project_code) {
            projectAudit = await dbAll('SELECT * FROM project_audit_trail WHERE project_code = ? ORDER BY id DESC', [order.project_code]);
        }

        res.json({
            order_id: order.id,
            po_number: order.po_number,
            created_by: order.created_by || 'Sistema',
            created_at: order.created_at,
            updated_at: order.updated_at,
            logs: orderLogs,
            projectAudit
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao buscar histórico da ordem: ' + err.message });
    }
});

// POST /api/supply-chain/orders - Cria nova ordem de importação / Container
app.post('/api/supply-chain/orders', authenticateToken, restrictToSupplyChain, supplyChainUpload.fields([
    { name: 'invoice_file', maxCount: 1 },
    { name: 'packing_list_file', maxCount: 1 },
    { name: 'bl_file', maxCount: 1 }
]), async (req, res) => {
    const user = req.user ? req.user.username : 'Sistema';
    const {
        po_number, supplier_id, supplier_name, invoice_number, invoice_date, currency,
        stage, fabrication_start_date, fabrication_end_date, container_id, vessel_name,
        bl_number, bl_date, origin_port, destination_port, etd_date, eta_port_date,
        eta_warehouse_date, payment_terms_type, payment_terms_desc, notes, items,
        transport_mode, courier_service, tracking_number
    } = req.body;

    if (!po_number || po_number.trim() === '') {
        return res.status(400).json({ error: 'O número da PO / Container é obrigatório.' });
    }
    if (!supplier_name || supplier_name.trim() === '') {
        return res.status(400).json({ error: 'O nome do fornecedor é obrigatório.' });
    }

    try {
        const cleanPo = po_number.trim();
        const existingPo = await dbGet('SELECT id, po_number, supplier_name FROM stock_orders WHERE LOWER(po_number) = LOWER(?)', [cleanPo]);
        if (existingPo) {
            return res.status(400).json({
                error: `Já existe uma ordem de importação cadastrada com o número de PO "${cleanPo}" (Fornecedor: ${existingPo.supplier_name}). Por favor, altere o campo "Número da PO / Container" (ex: adicione um sufixo como "${cleanPo}-02") para salvar.`
            });
        }

        let supplier = null;
        if (supplier_id) {
            supplier = await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [supplier_id]);
        } else {
            supplier = await dbGet('SELECT * FROM stock_suppliers WHERE name LIKE ?', [`%${supplier_name.trim()}%`]);
        }

        let parsedItems = [];
        if (items) {
            parsedItems = typeof items === 'string' ? JSON.parse(items) : items;
        }

        // Calcular valor total FOB
        const totalFob = parsedItems.reduce((sum, it) => sum + ((parseFloat(it.unit_price_fob) || 0) * (parseInt(it.qty_ordered) || 1)), 0);

        // Calcular prazos
        const calculatedDates = calculateOrderDates({
            invoice_date: invoice_date || new Date().toISOString().split('T')[0],
            fabrication_start_date,
            fabrication_end_date,
            etd_date,
            eta_port_date,
            eta_warehouse_date,
            bl_date
        }, supplier);

        // Arquivos
        let invoiceFilePath = null;
        let packingListFilePath = null;
        let blFilePath = null;

        if (req.files) {
            if (req.files.invoice_file && req.files.invoice_file[0]) {
                invoiceFilePath = 'uploads/' + req.files.invoice_file[0].filename;
            }
            if (req.files.packing_list_file && req.files.packing_list_file[0]) {
                packingListFilePath = 'uploads/' + req.files.packing_list_file[0].filename;
            }
            if (req.files.bl_file && req.files.bl_file[0]) {
                blFilePath = 'uploads/' + req.files.bl_file[0].filename;
            }
        }

        const hasProjectInNewOrder = Boolean(req.body.project_code || parsedItems.some(it => it && it.project_code));
        let resolvedNewTermsType = payment_terms_type || (supplier ? supplier.payment_terms_type : '120_DAYS_BL');
        if (hasProjectInNewOrder && supplier && supplier.project_payment_terms_type) {
            if (!payment_terms_type || payment_terms_type === supplier.payment_terms_type) {
                resolvedNewTermsType = supplier.project_payment_terms_type;
            }
        }
        let resolvedNewTermsDesc = payment_terms_desc || '';
        if (!resolvedNewTermsDesc) {
            if (supplier && resolvedNewTermsType === supplier.project_payment_terms_type && supplier.project_payment_terms_desc) {
                resolvedNewTermsDesc = supplier.project_payment_terms_desc;
            } else if (supplier && resolvedNewTermsType === supplier.payment_terms_type && supplier.payment_terms_desc) {
                resolvedNewTermsDesc = supplier.payment_terms_desc;
            } else {
                resolvedNewTermsDesc = getPaymentTermsDefaultDesc(resolvedNewTermsType);
            }
        }

        const runResult = await dbRun(`INSERT INTO stock_orders (
            po_number, supplier_id, supplier_name, invoice_number, invoice_date, currency,
            total_fob_value, stage, fabrication_start_date, fabrication_end_date, container_id,
            vessel_name, bl_number, bl_date, origin_port, destination_port, etd_date,
            eta_port_date, eta_warehouse_date, payment_terms_type, payment_terms_desc,
            invoice_file_path, packing_list_file_path, bl_file_path, notes, is_rollover_order,
            transport_mode, courier_service, tracking_number,
            stage_entry_date, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`, [
            po_number.trim(), supplier ? supplier.id : null, supplier ? supplier.name : supplier_name.trim(),
            invoice_number || null, invoice_date || new Date().toISOString().split('T')[0], currency || 'USD',
            totalFob, stage || 'PO_EMITIDA',
            calculatedDates.fabrication_start_date, calculatedDates.fabrication_end_date,
            container_id || null, vessel_name || null, bl_number || null, bl_date || null,
            origin_port || 'Ningbo, China', destination_port || 'Santos (SP)',
            calculatedDates.etd_date, calculatedDates.eta_port_date, calculatedDates.eta_warehouse_date,
            resolvedNewTermsType,
            resolvedNewTermsDesc,
            invoiceFilePath, packingListFilePath, blFilePath, notes || '',
            transport_mode || 'MARITIMO', courier_service || null, tracking_number || null,
            new Date().toISOString(), user, new Date().toISOString(), new Date().toISOString()
        ]);

        const orderId = runResult.lastID;

        // Inserir Itens
        for (const it of parsedItems) {
            const qty = parseInt(it.qty_ordered) || 1;
            const price = parseFloat(it.unit_price_fob) || 0;
            const total = qty * price;
            let clientName = it.client_name;
            if (it.project_code && !clientName) {
                const prj = await dbGet('SELECT client FROM projects WHERE code = ?', [it.project_code]);
                if (prj) clientName = prj.client;
            }
            await dbRun(`INSERT INTO stock_order_items (
                order_id, sku, description, qty_ordered, qty_shipped, qty_backorder, unit_price_fob, total_price_fob, status, notes, created_at, project_code, client_name
            ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, 'ORDERED', ?, ?, ?, ?)`, [
                orderId, (it.sku || '').trim().toUpperCase(), it.description || '', qty, price, total, it.notes || '', new Date().toISOString(), it.project_code || null, clientName || null
            ]);
        }

        const firstPrjItem = parsedItems.find(it => it.project_code);
        if (firstPrjItem) {
            let prjClient = firstPrjItem.client_name;
            if (!prjClient) {
                const prj = await dbGet('SELECT client FROM projects WHERE code = ?', [firstPrjItem.project_code]);
                if (prj) prjClient = prj.client;
            }
            await dbRun('UPDATE stock_orders SET project_code = ?, client_name = ? WHERE id = ?', [firstPrjItem.project_code, prjClient || null, orderId]);
        }

        // Gerar parcelas de pagamento com base na regra do fornecedor
        const createdOrder = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderId]);
        const payments = calculatePaymentInstallments(createdOrder, supplier);
        for (const p of payments) {
            await dbRun(`INSERT INTO stock_order_payments (
                order_id, installment_number, description, percentage, amount_currency, currency, due_date, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
                orderId, p.installment_number, p.description, p.percentage, p.amount_currency, p.currency, p.due_date, p.status, new Date().toISOString()
            ]);
        }

        // Registrar auditoria
        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            new Date().toISOString(),
            '#38bdf8',
            `<strong>[SUPPLY CHAIN]</strong> Nova ordem de importação de estoque <strong>${po_number}</strong> (${supplier_name}) criada por <strong>${user}</strong> com ${parsedItems.length} modelos de máquina.`
        ]);

        createdOrder.items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ?', [orderId]);
        createdOrder.payments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [orderId]);

        res.status(201).json(createdOrder);
    } catch (err) {
        console.error('[CREATE ORDER ERROR]', err);
        if (err.message && err.message.includes('UNIQUE constraint failed: stock_orders.po_number')) {
            return res.status(400).json({
                error: `Já existe uma ordem de importação cadastrada com o número de PO "${po_number}". Por favor, altere o campo "Número da PO / Container" (ex: adicione um sufixo como "${po_number}-02") para salvar.`
            });
        }
        res.status(500).json({ error: 'Erro ao criar ordem de importação: ' + err.message });
    }
});

// PUT /api/supply-chain/orders/:id - Atualiza dados logísticos e status do container/PO
app.put('/api/supply-chain/orders/:id', authenticateToken, restrictToSupplyChain, supplyChainUpload.fields([
    { name: 'invoice_file', maxCount: 1 },
    { name: 'packing_list_file', maxCount: 1 },
    { name: 'bl_file', maxCount: 1 }
]), async (req, res) => {
    const orderId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';
    const {
        po_number, supplier_id, supplier_name, invoice_number, invoice_date, currency,
        stage, fabrication_start_date, fabrication_end_date, container_id, vessel_name,
        bl_number, bl_date, origin_port, destination_port, etd_date, eta_port_date,
        eta_warehouse_date, actual_arrival_date, payment_terms_type, payment_terms_desc, notes, items,
        customs_regime, dta_number, eadi_entry_date, eadi_da_number,
        transport_mode, courier_service, tracking_number
    } = req.body;

    try {
        const existing = await resolveOrMaterializeStockOrder(orderId, user);
        if (!existing) {
            return res.status(404).json({ error: 'Ordem de importação não encontrada.' });
        }
        const realId = existing.id;

        if (po_number && po_number.trim() && po_number.trim().toLowerCase() !== (existing.po_number || '').toLowerCase()) {
            const conflictPo = await dbGet('SELECT id, po_number FROM stock_orders WHERE LOWER(po_number) = LOWER(?) AND id != ?', [po_number.trim(), realId]);
            if (conflictPo) {
                return res.status(400).json({ error: `Já existe outra ordem cadastrada com o número de PO "${po_number.trim()}".` });
            }
        }

        let invoiceFilePath = existing.invoice_file_path;
        let packingListFilePath = existing.packing_list_file_path;
        let blFilePath = existing.bl_file_path;

        if (req.files) {
            if (req.files.invoice_file && req.files.invoice_file[0]) {
                invoiceFilePath = 'uploads/' + req.files.invoice_file[0].filename;
            }
            if (req.files.packing_list_file && req.files.packing_list_file[0]) {
                packingListFilePath = 'uploads/' + req.files.packing_list_file[0].filename;
            }
            if (req.files.bl_file && req.files.bl_file[0]) {
                blFilePath = 'uploads/' + req.files.bl_file[0].filename;
            }
        }

        const updatedStage = stage || existing.stage;
        let actualArrival = actual_arrival_date !== undefined ? actual_arrival_date : existing.actual_arrival_date;
        if (updatedStage === 'DOCA_GALPAO' && !actualArrival) {
            actualArrival = new Date().toISOString().split('T')[0];
        }
        let stageEntry = existing.stage_entry_date || existing.created_at;
        if (updatedStage !== existing.stage) {
            stageEntry = new Date().toISOString();
        }

        const resolvedUpdateTermsType = payment_terms_type || existing.payment_terms_type;
        const resolvedUpdateTermsDesc = payment_terms_desc !== undefined
            ? payment_terms_desc
            : (payment_terms_type && payment_terms_type !== existing.payment_terms_type
                ? (getPaymentTermsDefaultDesc(payment_terms_type) || existing.payment_terms_desc)
                : existing.payment_terms_desc);

        await dbRun(`UPDATE stock_orders SET 
            po_number = ?, supplier_id = ?, supplier_name = ?, invoice_number = ?,
            invoice_date = ?, currency = ?, stage = ?, fabrication_start_date = ?,
            fabrication_end_date = ?, container_id = ?, vessel_name = ?, bl_number = ?,
            bl_date = ?, origin_port = ?, destination_port = ?, etd_date = ?,
            eta_port_date = ?, eta_warehouse_date = ?, actual_arrival_date = ?,
            payment_terms_type = ?, payment_terms_desc = ?, invoice_file_path = ?,
            packing_list_file_path = ?, bl_file_path = ?, notes = ?,
            customs_regime = ?, dta_number = ?, eadi_entry_date = ?, eadi_da_number = ?,
            transport_mode = ?, courier_service = ?, tracking_number = ?,
            stage_entry_date = ?, updated_at = ?
            WHERE id = ?`, [
            po_number || existing.po_number,
            supplier_id !== undefined ? supplier_id : existing.supplier_id,
            supplier_name || existing.supplier_name,
            invoice_number !== undefined ? invoice_number : existing.invoice_number,
            invoice_date || existing.invoice_date,
            currency || existing.currency,
            updatedStage,
            fabrication_start_date || existing.fabrication_start_date,
            fabrication_end_date || existing.fabrication_end_date,
            container_id !== undefined ? container_id : existing.container_id,
            vessel_name !== undefined ? vessel_name : existing.vessel_name,
            bl_number !== undefined ? bl_number : existing.bl_number,
            bl_date !== undefined ? bl_date : existing.bl_date,
            origin_port || existing.origin_port,
            destination_port || existing.destination_port,
            etd_date || existing.etd_date,
            eta_port_date || existing.eta_port_date,
            eta_warehouse_date || existing.eta_warehouse_date,
            actualArrival,
            resolvedUpdateTermsType,
            resolvedUpdateTermsDesc,
            invoiceFilePath, packingListFilePath, blFilePath,
            notes !== undefined ? notes : existing.notes,
            customs_regime !== undefined ? customs_regime : existing.customs_regime,
            dta_number !== undefined ? dta_number : existing.dta_number,
            eadi_entry_date !== undefined ? eadi_entry_date : existing.eadi_entry_date,
            eadi_da_number !== undefined ? eadi_da_number : existing.eadi_da_number,
            transport_mode !== undefined ? transport_mode : (existing.transport_mode || 'MARITIMO'),
            courier_service !== undefined ? courier_service : existing.courier_service,
            tracking_number !== undefined ? tracking_number : existing.tracking_number,
            stageEntry,
            new Date().toISOString(),
            realId
        ]);

        if (existing.project_code) {
            const prjUpdates = {};
            if (transport_mode !== undefined) prjUpdates.import_transport_mode = transport_mode;
            if (courier_service !== undefined) prjUpdates.import_courier_service = courier_service;
            if (tracking_number !== undefined) prjUpdates.import_tracking_number = tracking_number;
            if (Object.keys(prjUpdates).length > 0) {
                const { sql, params } = buildDynamicUpdate('projects', prjUpdates, 'code = ?', [existing.project_code]);
                await dbRun(sql, params);
            }
        }

        // Se foram enviados itens novos ou modificados
        if (items) {
            const parsedItems = typeof items === 'string' ? JSON.parse(items) : items;
            if (Array.isArray(parsedItems) && parsedItems.length > 0) {
                // Atualizar ou inserir itens
                let sumFob = 0;
                for (const it of parsedItems) {
                    const qty = parseInt(it.qty_ordered) || 1;
                    const price = parseFloat(it.unit_price_fob) || 0;
                    const total = qty * price;
                    sumFob += total;

                    let clientName = it.client_name;
                    if (it.project_code && !clientName) {
                        const prj = await dbGet('SELECT client FROM projects WHERE code = ?', [it.project_code]);
                        if (prj) clientName = prj.client;
                    }

                    if (it.id) {
                        await dbRun(`UPDATE stock_order_items SET 
                            sku = ?, description = ?, qty_ordered = ?, unit_price_fob = ?, total_price_fob = ?, notes = ?, project_code = ?, client_name = ?
                            WHERE id = ? AND order_id = ?`, [
                            (it.sku || '').trim().toUpperCase(), it.description || '', qty, price, total, it.notes || '', it.project_code || null, clientName || null, it.id, realId
                        ]);
                    } else {
                        await dbRun(`INSERT INTO stock_order_items (
                            order_id, sku, description, qty_ordered, qty_shipped, qty_backorder, unit_price_fob, total_price_fob, status, notes, created_at, project_code, client_name
                        ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, 'ORDERED', ?, ?, ?, ?)`, [
                            realId, (it.sku || '').trim().toUpperCase(), it.description || '', qty, price, total, it.notes || '', new Date().toISOString(), it.project_code || null, clientName || null
                        ]);
                    }
                }
                await dbRun('UPDATE stock_orders SET total_fob_value = ? WHERE id = ?', [sumFob, realId]);
            }
        }

        // Recalcular datas de vencimento de pagamentos se data do BL ou Invoice mudou
        await refreshOrderPaymentDates(realId);

        const updated = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [realId]);
        updated.items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ?', [realId]);
        updated.payments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [realId]);

        res.json(updated);
    } catch (err) {
        console.error('[UPDATE ORDER ERROR]', err);
        if (err.message && err.message.includes('UNIQUE constraint failed: stock_orders.po_number')) {
            return res.status(400).json({ error: `O número de PO informado já existe em outra ordem no sistema.` });
        }
        res.status(500).json({ error: 'Erro ao atualizar ordem de importação: ' + err.message });
    }
});

// PUT /api/supply-chain/items/:id/allocation - Aloca / Realoca item de importação para Projeto ou Estoque
app.put('/api/supply-chain/items/:id/allocation', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const itemId = parseInt(req.params.id);
        const { project_code } = req.body || {};
        let clientName = null;

        if (project_code) {
            const shortCode = project_code.replace(/^PRJTEC0+/, 'PRJ');
            const prj = await dbGet('SELECT client FROM projects WHERE code = ? OR code = ?', [project_code, shortCode]);
            if (prj) clientName = prj.client;
        }

        await dbRun('UPDATE stock_order_items SET project_code = ?, client_name = ? WHERE id = ?', [
            project_code || null, clientName || null, itemId
        ]);

        // Registrar auditoria
        const it = await dbGet('SELECT * FROM stock_order_items WHERE id = ?', [itemId]);
        const user = req.user ? req.user.username : 'Sistema';
        const destDesc = project_code ? `Projeto ${project_code}${clientName ? ' (' + clientName + ')' : ''}` : 'Estoque Geral Tecfag';
        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            new Date().toISOString(),
            '#a855f7',
            `<strong>[SUPPLY CHAIN]</strong> Item #${itemId} (${it ? it.sku : 'Máquina'}) realocado para <strong>${destDesc}</strong> por <strong>${user}</strong>.`
        ]);

        res.json({ success: true, project_code: project_code || null, client_name: clientName || null });
    } catch (err) {
        console.error('[ITEM ALLOCATION ERROR]', err);
        res.status(500).json({ error: 'Erro ao alocar item: ' + err.message });
    }
});

// POST /api/supply-chain/orders/:id/advance-stage - Avança etapa do pipeline (com suporte a EADI)
app.post('/api/supply-chain/orders/:id/advance-stage', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const orderId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';
    const { target_stage } = req.body || {};
    const stages = ['PO_EMITIDA', 'EM_FABRICACAO', 'PACKING_LIST_EMBARQUE', 'NO_NAVIO', 'NO_PORTO_DESEMBARACO', 'ENTREPOSTADO_EADI', 'DOCA_GALPAO'];
    const stageLabels = {
        'PO_EMITIDA': 'Proforma',
        'EM_FABRICACAO': 'Em Fabricação no Exterior',
        'PACKING_LIST_EMBARQUE': 'Packing List & Carga Pronta',
        'NO_NAVIO': 'Em Trânsito Marítimo',
        'NO_PORTO_DESEMBARACO': 'No Porto / Desembaraço Aduaneiro',
        'ENTREPOSTADO_EADI': 'Porto Seco (EADI Bauru)',
        'DOCA_GALPAO': 'Entregue na Doca / Estoque Tecfag'
    };

    try {
        let order = await resolveOrMaterializeStockOrder(orderId, user);
        if (!order) {
            return res.status(404).json({ error: 'Ordem não encontrada.' });
        }

        let nextStage;
        if (target_stage && stages.includes(target_stage)) {
            nextStage = target_stage;
        } else {
            const currentIndex = stages.indexOf(order.stage);
            if (currentIndex === -1 || currentIndex >= stages.length - 1) {
                return res.status(400).json({ error: 'A ordem já está na etapa final ou inválida.' });
            }
            if (order.stage === 'NO_PORTO_DESEMBARACO') {
                nextStage = (order.customs_regime === 'EADI_BAURU') ? 'ENTREPOSTADO_EADI' : 'DOCA_GALPAO';
            } else {
                nextStage = stages[currentIndex + 1];
            }
        }

        // TRAVA DE INTEGRIDADE FISCAL DA DOCA TECFAG:
        // Bloqueia qualquer avanço para a Doca (Etapa 7) sem a comprovação da NF-e de Entrada
        if (nextStage === 'DOCA_GALPAO') {
            const hasExistingNfe = order.nfe_number && order.nfe_number.trim();
            const reqNfeNumber = (req.body && req.body.nfe_number) ? req.body.nfe_number.trim() : null;
            if (!hasExistingNfe && !reqNfeNumber) {
                return res.status(400).json({
                    error: 'Trava de Integridade Fiscal: Não é permitido liberar a carga na Doca Tecfag sem comprovação e anexo da NF-e de Entrada.',
                    requires_nfe_gate: true,
                    order_id: order.id,
                    po_number: order.po_number
                });
            }
        }

        let actualArrival = order.actual_arrival_date;
        if (nextStage === 'DOCA_GALPAO') {
            if (!actualArrival) {
                actualArrival = new Date().toISOString().split('T')[0];
            }
        } else {
            // Se saiu da Doca Tecfag (ex: retornando para o EADI ou porto), zera a data de chegada na doca
            actualArrival = null;
        }

        // Se a ordem avançou para DOCA_GALPAO (Chegada Tecfag / Liberado) e possui projeto vinculado:
        // Verifica se TODOS os fornecedores deste projeto já chegaram na Doca antes de avançar para Fase 6!
        if (nextStage === 'DOCA_GALPAO' && order.project_code) {
            const allLinked = await dbAll("SELECT id, po_number, supplier_name, stage FROM stock_orders WHERE project_code = ?", [order.project_code]);
            const pendingOrders = allLinked.filter(o => o.id !== order.id && o.stage !== 'DOCA_GALPAO');

            if (pendingOrders.length === 0) {
                const nowIso = new Date().toISOString();
                const prjRow = await dbGet("SELECT checklist FROM projects WHERE code = ?", [order.project_code]);
                let chk = {};
                try { chk = JSON.parse(prjRow ? prjRow.checklist : '{}'); } catch(e) {}
                ['producao', 'embarque', 'pagamento', 'fedex', 'transporte_maritimo', 'desembaraco', 'chegada_tecfag'].forEach(k => {
                    chk[k] = true;
                });
                await dbRun("UPDATE projects SET fase = 6, checklist = ?, faseEntryDate = ?, lastUpdate = ? WHERE code = ?", [
                    JSON.stringify(chk), nowIso, nowIso, order.project_code
                ]);
                await recordAuditLog(order.project_code, user, `Todos os equipamentos da linha (${allLinked.length}/${allLinked.length}) foram entregues na Doca Tecfag. Projeto avançado para Fase 6 (Oficina, Setup & SAT).`);
                console.log(`[SUPPLY CHAIN -> PROJETOS] Todas as ${allLinked.length} ordens do projeto ${order.project_code} na Doca. Avançado para Fase 6.`);
            } else {
                const pendingNames = pendingOrders.map(o => `${o.po_number} (${o.supplier_name})`).join(', ');
                await recordAuditLog(order.project_code, user, `Equipamento da ordem ${order.po_number} (${order.supplier_name}) recebido na Doca Tecfag. Aguardando chegada de ${pendingOrders.length} ordem(ns): ${pendingNames} para liberar a montagem na Oficina.`);
                console.log(`[SUPPLY CHAIN GATING] Projeto ${order.project_code}: ${allLinked.length - pendingOrders.length}/${allLinked.length} ordens na Doca. Aguardando: ${pendingNames}.`);
            }
        } else if (order.stage === 'DOCA_GALPAO' && nextStage !== 'DOCA_GALPAO' && order.project_code) {
            // Se estava na DOCA_GALPAO e foi revertida para etapa anterior (ex: EADI Bauru), atualiza o projeto para Fase 5
            const nowIso = new Date().toISOString();
            const prjRow = await dbGet("SELECT checklist, fase FROM projects WHERE code = ?", [order.project_code]);
            if (prjRow) {
                let chk = {};
                try { chk = JSON.parse(prjRow.checklist || '{}'); } catch(e) {}
                chk.chegada_tecfag = false;
                const newFase = prjRow.fase === 6 ? 5 : prjRow.fase;
                await dbRun("UPDATE projects SET fase = ?, checklist = ?, lastUpdate = ? WHERE code = ?", [
                    newFase, JSON.stringify(chk), nowIso, order.project_code
                ]);
                await recordAuditLog(order.project_code, user, `Status de chegada retificado: container retornado para a etapa ${stageLabels[nextStage] || nextStage}. Projeto retornado à Fase 5.`);
            }
        }

        // Sincronização Automática: quando uma ordem avança no Comex, atualiza os marcos do projeto sem exigir cliques manuais no Copiloto
        if (order.project_code && nextStage !== 'DOCA_GALPAO') {
            const nowIso = new Date().toISOString();
            const prjRow = await dbGet("SELECT checklist, fase FROM projects WHERE code = ?", [order.project_code]);
            if (prjRow) {
                let chk = {};
                try { chk = JSON.parse(prjRow.checklist || '{}'); } catch(e) {}
                let changed = false;
                if (nextStage === 'EM_FABRICACAO' && !chk.producao) { chk.producao = true; changed = true; }
                if (nextStage === 'PACKING_LIST_EMBARQUE' && !chk.embarque) { chk.embarque = true; changed = true; }
                if (nextStage === 'NO_NAVIO' && !chk.transporte_maritimo) { chk.transporte_maritimo = true; changed = true; }
                if ((nextStage === 'NO_PORTO_DESEMBARACO' || nextStage === 'ENTREPOSTADO_EADI') && !chk.desembaraco) { chk.desembaraco = true; changed = true; }
                if (changed) {
                    await dbRun("UPDATE projects SET checklist = ?, lastUpdate = ? WHERE code = ?", [JSON.stringify(chk), nowIso, order.project_code]);
                }
            }
        }

        let eadiEntry = order.eadi_entry_date;
        let customsRegime = order.customs_regime;
        if (nextStage === 'ENTREPOSTADO_EADI') {
            if (!eadiEntry) eadiEntry = new Date().toISOString().split('T')[0];
            customsRegime = 'EADI_BAURU';

            // Inicializar qty_eadi_admitted em stock_order_items se ainda for 0
            const items = await dbAll('SELECT id, qty_ordered, qty_shipped, qty_eadi_admitted FROM stock_order_items WHERE order_id = ?', [order.id]);
            for (const it of items) {
                if (!it.qty_eadi_admitted || it.qty_eadi_admitted <= 0) {
                    const admitted = it.qty_shipped > 0 ? it.qty_shipped : it.qty_ordered;
                    await dbRun('UPDATE stock_order_items SET qty_eadi_admitted = ? WHERE id = ?', [admitted, it.id]);
                }
            }
        }

        const nowIso = new Date().toISOString();
        await dbRun(`UPDATE stock_orders SET 
            stage = ?, actual_arrival_date = ?, eadi_entry_date = ?, customs_regime = ?, stage_entry_date = ?, updated_at = ? 
            WHERE id = ?`, [
            nextStage, actualArrival, eadiEntry, customsRegime, nowIso, nowIso, order.id
        ]);

        const currentIndex = stages.indexOf(order.stage);
        const targetIndex = stages.indexOf(nextStage);
        const actionVerb = (targetIndex < currentIndex) ? 'retornou para a etapa' : 'avançou para a etapa';
        const badgeColor = nextStage === 'ENTREPOSTADO_EADI' ? '#f59e0b' : (nextStage === 'DOCA_GALPAO' ? '#10b981' : '#a855f7');
        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            new Date().toISOString(),
            badgeColor,
            `<strong>[SUPPLY CHAIN]</strong> Container/PO <strong>${order.po_number}</strong> ${actionVerb} <strong>${stageLabels[nextStage] || nextStage}</strong> (por ${user}).`
        ]);

        const updated = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderId]);
        res.json({ success: true, order: updated });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao avançar etapa: ' + err.message });
    }
});

// POST /api/supply-chain/orders/:id/advance-doca - Trava de Doca: Entrada Física com NF-e e De-Para de SKUs
app.post('/api/supply-chain/orders/:id/advance-doca', authenticateToken, restrictToSupplyChain, supplyChainUpload.single('nfe_file'), async (req, res) => {
    const orderId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';
    const {
        nfe_number,
        nfe_date,
        nfe_access_key,
        di_number,
        items_mapping,
        actual_arrival_date
    } = req.body;

    if (!nfe_number || !nfe_number.trim()) {
        return res.status(400).json({ error: 'O número da NF-e de entrada é obrigatório para liberar a entrada na Doca Tecfag.' });
    }

    try {
        const now = new Date().toISOString();
        const order = await resolveOrMaterializeStockOrder(orderId, user);
        if (!order) {
            return res.status(404).json({ error: 'Ordem de importação não encontrada.' });
        }

        const nfeFilePath = req.file ? ('uploads/' + req.file.filename) : (order.nfe_file_path || null);
        const arrivalDate = actual_arrival_date || now.split('T')[0];
        const nfeDateVal = nfe_date || now.split('T')[0];

        // Processar múltiplas DANFEs (Multi-DANFE / Múltiplas Adições de Importação)
        let parsedNfes = [];
        if (req.body.nfes_json) {
            try {
                parsedNfes = typeof req.body.nfes_json === 'string' ? JSON.parse(req.body.nfes_json) : req.body.nfes_json;
            } catch (e) {
                console.warn('[ADVANCE-DOCA] Erro ao parsear nfes_json:', e);
            }
        }

        if (Array.isArray(parsedNfes) && parsedNfes.length > 0) {
            for (const n of parsedNfes) {
                if (n.nfe_number) {
                    await dbRun(`INSERT INTO stock_order_nfes (
                        order_id, nfe_number, nfe_series, nfe_date, nfe_access_key, di_number, addition_number, total_value, file_path, file_name, items_json, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
                        order.id,
                        String(n.nfe_number).trim(),
                        n.nfe_series || '1',
                        n.nfe_date || nfeDateVal,
                        n.nfe_access_key ? String(n.nfe_access_key).trim() : null,
                        n.di_number ? String(n.di_number).trim() : (di_number ? di_number.trim() : null),
                        n.addition_number ? String(n.addition_number).trim() : null,
                        parseFloat(n.total_value) || 0.0,
                        n.file_path || nfeFilePath,
                        n.file_name || (req.file ? req.file.originalname : null),
                        n.items ? JSON.stringify(n.items) : null,
                        now
                    ]);
                }
            }
        } else if (nfe_number && nfe_number.trim()) {
            await dbRun(`INSERT INTO stock_order_nfes (
                order_id, nfe_number, nfe_series, nfe_date, nfe_access_key, di_number, addition_number, total_value, file_path, file_name, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
                order.id,
                nfe_number.trim(),
                req.body.nfe_series || '1',
                nfeDateVal,
                nfe_access_key ? nfe_access_key.trim() : null,
                di_number ? di_number.trim() : null,
                req.body.addition_number || null,
                parseFloat(req.body.total_value) || 0.0,
                nfeFilePath,
                req.file ? req.file.originalname : null,
                now
            ]);
        }

        // Consolidar número das NF-es vinculadas para exibição no card
        const allNfes = await dbAll('SELECT DISTINCT nfe_number FROM stock_order_nfes WHERE order_id = ? ORDER BY id ASC', [order.id]);
        const consolidatedNfeNumbers = allNfes.length > 0 ? allNfes.map(x => x.nfe_number).join(', ') : nfe_number.trim();

        // Atualizar itens com o código interno Tecfag (De-Para) e registrar na tabela permanente de mapeamento
        let parsedMappings = [];
        if (items_mapping) {
            try {
                parsedMappings = typeof items_mapping === 'string' ? JSON.parse(items_mapping) : items_mapping;
            } catch (e) {
                console.warn('[ADVANCE-DOCA] Erro ao parsear items_mapping:', e);
            }
        }

        if (Array.isArray(parsedMappings) && parsedMappings.length > 0) {
            for (const mapItem of parsedMappings) {
                if (mapItem.id && mapItem.tecfag_sku) {
                    const cleanTecfagSku = mapItem.tecfag_sku.trim().toUpperCase();
                    await dbRun('UPDATE stock_order_items SET tecfag_sku = ? WHERE id = ? AND order_id = ?', [
                        cleanTecfagSku, mapItem.id, order.id
                    ]);

                    // Salvar na memória permanente de De-Para (supplier_sku_mappings)
                    const itRow = await dbGet('SELECT sku, description FROM stock_order_items WHERE id = ?', [mapItem.id]);
                    if (itRow && itRow.sku) {
                        await dbRun(`INSERT INTO supplier_sku_mappings (
                            supplier_id, supplier_name, supplier_sku, tecfag_sku, description, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(supplier_sku, tecfag_sku) DO UPDATE SET updated_at = excluded.updated_at, description = excluded.description`, [
                            order.supplier_id || null,
                            order.supplier_name || null,
                            itRow.sku.trim().toUpperCase(),
                            cleanTecfagSku,
                            itRow.description || null,
                            now,
                            now
                        ]).catch(e => console.warn('[SKU MAPPING INSERT]', e.message));
                    }
                }
            }
        }

        // Atualizar ordem para DOCA_GALPAO com os dados fiscais e data de chegada na doca
        await dbRun(`UPDATE stock_orders SET 
            stage = 'DOCA_GALPAO',
            actual_arrival_date = ?,
            nfe_number = ?,
            nfe_date = ?,
            nfe_access_key = ?,
            nfe_file_path = ?,
            di_number = COALESCE(?, di_number),
            stage_entry_date = ?,
            updated_at = ?
            WHERE id = ?`, [
            arrivalDate,
            consolidatedNfeNumbers,
            nfeDateVal,
            nfe_access_key ? nfe_access_key.trim() : null,
            nfeFilePath,
            di_number ? di_number.trim() : null,
            now,
            now,
            order.id
        ]);

        // Se houver projeto vinculado, verifica convergência de todos os fornecedores antes de avançar para Fase 6
        if (order.project_code) {
            const allLinked = await dbAll("SELECT id, po_number, supplier_name, stage FROM stock_orders WHERE project_code = ?", [order.project_code]);
            const pendingOrders = allLinked.filter(o => o.id !== order.id && o.stage !== 'DOCA_GALPAO');

            // Sincronizar DANFEs de todos os fornecedores do projeto (Shanghai Royal + Wenzhou Urban + outros)
            const allProjectDanfes = await syncProjectDanfeNumbersFromAllOrders(order.project_code);
            const danfeDisplay = allProjectDanfes || consolidatedNfeNumbers;

            if (pendingOrders.length === 0) {
                const nowIso = new Date().toISOString();
                const prjRow = await dbGet("SELECT checklist FROM projects WHERE code = ?", [order.project_code]);
                let chk = {};
                try { chk = JSON.parse(prjRow ? prjRow.checklist : '{}'); } catch(e) {}
                ['producao', 'embarque', 'pagamento', 'fedex', 'transporte_maritimo', 'desembaraco', 'chegada_tecfag'].forEach(k => {
                    chk[k] = true;
                });
                await dbRun("UPDATE projects SET fase = 6, checklist = ?, faseEntryDate = ?, lastUpdate = ? WHERE code = ?", [
                    JSON.stringify(chk), nowIso, nowIso, order.project_code
                ]);
                await recordAuditLog(order.project_code, user, `Entrada fiscal validada na Doca Tecfag via NF-e(s) nº ${danfeDisplay}. Todos os equipamentos da linha (${allLinked.length}/${allLinked.length}) estão na Doca. Projeto liberado para Fase 6 (Oficina, Setup & SAT).`);
                console.log(`[DOCA GATING] Todos os ${allLinked.length} fornecedores do projeto ${order.project_code} na Doca. Projeto liberado para Oficina.`);
            } else {
                const pendingNames = pendingOrders.map(o => `${o.po_number} (${o.supplier_name})`).join(', ');
                await recordAuditLog(order.project_code, user, `Entrada fiscal da ordem ${order.po_number} (${order.supplier_name}) validada na Doca via NF-e nº ${consolidatedNfeNumbers}. Aguardando chegada de ${pendingOrders.length} ordem(ns): ${pendingNames} para liberar a montagem na Oficina.`);
                console.log(`[DOCA GATING] Projeto ${order.project_code}: ${allLinked.length - pendingOrders.length}/${allLinked.length} ordens na Doca. Aguardando: ${pendingNames}.`);
            }
        }

        // Registrar no log geral do sistema
        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            now,
            '#10b981',
            `<strong>[DOCA TECFAG]</strong> Container/PO <strong>${order.po_number}</strong> liberado na Doca Tecfag sob a <strong>NF-e nº ${consolidatedNfeNumbers}</strong> (por ${user}).`
        ]);

        const updated = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderId]);
        res.json({ success: true, order: updated });
    } catch (err) {
        console.error('[ADVANCE DOCA ERROR]', err);
        res.status(500).json({ error: 'Erro ao validar entrada na doca: ' + err.message });
    }
});

// GET /api/supply-chain/sku-mappings - Retorna catálogo de equivalência De-Para de SKUs
app.get('/api/supply-chain/sku-mappings', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const mappings = await dbAll('SELECT * FROM supplier_sku_mappings ORDER BY supplier_sku ASC');
        res.json(mappings);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao listar mapeamentos De-Para: ' + err.message });
    }
});

// POST /api/supply-chain/orders/:id/eadi-clearance - Registrar Nacionalização Parcial / Baixa de Lote do EADI
app.post('/api/supply-chain/orders/:id/eadi-clearance', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const orderId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';
    const {
        di_number,
        di_date,
        exchange_rate,
        total_tax_paid,
        tax_ii,
        tax_ipi,
        tax_pis_cofins,
        tax_icms,
        storage_cost_paid,
        other_costs,
        nfe_number,
        destination_type,
        destination_project_id,
        notes,
        di_file_path,
        items
    } = req.body;

    if (!di_number || !di_date || !items || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ error: 'Número da DI, Data da DI e pelo menos um item são obrigatórios.' });
    }

    try {
        const order = await resolveOrMaterializeStockOrder(orderId, user);
        if (!order) return res.status(404).json({ error: 'Ordem não encontrada.' });

        // Trava de Segurança: Impedir duplicidade de D.I. / DUIMP no sistema
        const cleanDi = di_number.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
        if (cleanDi) {
            const existingClearance = await dbGet(`
                SELECT c.*, o.po_number, o.container_id 
                FROM stock_eadi_clearances c
                LEFT JOIN stock_orders o ON c.order_id = o.id
                WHERE LOWER(REPLACE(REPLACE(REPLACE(REPLACE(c.di_number, '/', ''), '-', ''), '.', ''), ' ', '')) = ?
                LIMIT 1
            `, [cleanDi]);

            if (existingClearance) {
                const orderRef = existingClearance.po_number || existingClearance.container_id || `ID #${existingClearance.order_id}`;
                const dataRef = existingClearance.di_date ? new Date(existingClearance.di_date + 'T12:00:00Z').toLocaleDateString('pt-BR') : 'data anterior';
                return res.status(400).json({
                    error: `Bloqueio de Duplicidade: A D.I. "${di_number}" já foi registrada anteriormente no sistema em ${dataRef} para a ordem ${orderRef}. Não é permitido registrar a mesma D.I. duas vezes.`
                });
            }
        }

        // Validação de saldos disponíveis
        const orderItems = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ?', [order.id]);
        const itemMap = {};
        orderItems.forEach(it => itemMap[it.id] = it);

        const currentClearances = await dbAll(`
            SELECT ci.order_item_id, SUM(ci.qty_cleared) as total_cleared
            FROM stock_eadi_clearance_items ci
            JOIN stock_eadi_clearances c ON ci.clearance_id = c.id
            WHERE c.order_id = ?
            GROUP BY ci.order_item_id
        `, [order.id]);
        const clearedMap = {};
        currentClearances.forEach(r => clearedMap[r.order_item_id] = r.total_cleared || 0);

        for (const it of items) {
            const original = itemMap[it.order_item_id];
            if (!original) {
                return res.status(400).json({ error: `Item ID ${it.order_item_id} não pertence a esta ordem.` });
            }
            const admitted = original.qty_eadi_admitted > 0 ? original.qty_eadi_admitted : (original.qty_shipped > 0 ? original.qty_shipped : original.qty_ordered);
            const alreadyCleared = clearedMap[it.order_item_id] || 0;
            const available = admitted - alreadyCleared;
            if (parseInt(it.qty_cleared) > available) {
                return res.status(400).json({ error: `Quantidade informada (${it.qty_cleared}) para ${it.sku} excede o saldo disponível no EADI (${available}).` });
            }
        }

        // Inserir cabeçalho do desembaraço
        const clRes = await dbRun(`
            INSERT INTO stock_eadi_clearances (
                order_id, di_number, di_date, exchange_rate, total_tax_paid,
                tax_ii, tax_ipi, tax_pis_cofins, tax_icms, storage_cost_paid,
                other_costs, nfe_number, destination_type, destination_project_id,
                notes, di_file_path, created_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            order.id,
            di_number.trim(),
            di_date,
            parseFloat(exchange_rate) || 1.0,
            parseFloat(total_tax_paid) || 0.0,
            parseFloat(tax_ii) || 0.0,
            parseFloat(tax_ipi) || 0.0,
            parseFloat(tax_pis_cofins) || 0.0,
            parseFloat(tax_icms) || 0.0,
            parseFloat(storage_cost_paid) || 0.0,
            parseFloat(other_costs) || 0.0,
            (nfe_number || '').trim(),
            destination_type || 'DOCA_TECFAG',
            destination_project_id ? String(destination_project_id).trim() : null,
            (notes || '').trim(),
            (di_file_path || '').trim() || null,
            user,
            new Date().toISOString()
        ]);

        const clearanceId = clRes.lastID;

        // Inserir itens baixados
        let totalItemsCleared = 0;
        for (const it of items) {
            const qty = parseInt(it.qty_cleared);
            if (qty > 0) {
                totalItemsCleared += qty;
                const unitPrice = parseFloat(it.unit_price_fob) || 0.0;
                await dbRun(`
                    INSERT INTO stock_eadi_clearance_items (
                        clearance_id, order_item_id, sku, qty_cleared, unit_price_fob, total_price_fob
                    ) VALUES (?, ?, ?, ?, ?, ?)
                `, [
                    clearanceId,
                    it.order_item_id,
                    it.sku,
                    qty,
                    unitPrice,
                    qty * unitPrice
                ]);
            }
        }

        // Se vinculado a um projeto de automação, registrar histórico
        if (destination_project_id) {
            const proj = await dbGet('SELECT code, client FROM projects WHERE code = ?', [String(destination_project_id).trim()]);
            if (proj) {
                const itemsSummary = items.filter(i => parseInt(i.qty_cleared) > 0).map(i => `${i.qty_cleared}x ${i.sku}`).join(', ');
                await dbRun(`
                    INSERT INTO comments (projectCode, user, message, dateAdded)
                    VALUES (?, ?, ?, ?)
                `, [
                    proj.code,
                    user,
                    `[SUPPLY CHAIN / EADI] ${itemsSummary} nacionalizada(s) sob DI ${di_number} (Container: ${order.container_id || order.po_number}) e vinculada(s) a este projeto.`,
                    new Date().toISOString()
                ]);
            }
        }

        // Log no sistema
        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            new Date().toISOString(),
            '#f59e0b',
            `<strong>[EADI BAURU]</strong> Baixa parcial de <strong>${totalItemsCleared} máquina(s)</strong> registrada sob DI <strong>${di_number}</strong> para a ordem <strong>${order.po_number}</strong> (por ${user}).`
        ]);

        // Verificar se todo o container foi 100% nacionalizado
        const updatedClearances = await dbAll(`
            SELECT ci.order_item_id, SUM(ci.qty_cleared) as total_cleared
            FROM stock_eadi_clearance_items ci
            JOIN stock_eadi_clearances c ON ci.clearance_id = c.id
            WHERE c.order_id = ?
            GROUP BY ci.order_item_id
        `, [order.id]);
        const updatedClearedMap = {};
        updatedClearances.forEach(r => updatedClearedMap[r.order_item_id] = r.total_cleared || 0);

        let allCleared = true;
        for (const orig of orderItems) {
            const admitted = orig.qty_eadi_admitted > 0 ? orig.qty_eadi_admitted : (orig.qty_shipped > 0 ? orig.qty_shipped : orig.qty_ordered);
            const clr = updatedClearedMap[orig.id] || 0;
            if (clr < admitted) {
                allCleared = false;
                break;
            }
        }

        if (allCleared) {
            await dbRun(`UPDATE stock_orders SET stage = 'DOCA_GALPAO', actual_arrival_date = ?, updated_at = ? WHERE id = ?`, [
                new Date().toISOString().split('T')[0],
                new Date().toISOString(),
                order.id
            ]);
            await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
                new Date().toISOString(),
                '#10b981',
                `<strong>[EADI BAURU]</strong> Container/PO <strong>${order.po_number}</strong> teve 100% de sua carga nacionalizada e foi transferido para Doca Tecfag / Estoque Concluído.`
            ]);
        }

        res.json({
            success: true,
            clearance_id: clearanceId,
            all_cleared: allCleared,
            message: allCleared ? 'Todas as máquinas foram nacionalizadas com sucesso! Container concluído.' : 'Nacionalização parcial registrada com sucesso!'
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao registrar baixa no EADI: ' + err.message });
    }
});

// Verifica se o usuário está bloqueado de realizar ajuste manual de saldo físico no EADI (somente baixa via D.I. / DUIMP)
function isRestrictedFromManualEadiAudit(reqUser) {
    if (!reqUser) return false;
    const uname = String(reqUser.username || '').trim().toLowerCase();
    const uemail = String(reqUser.email || '').trim().toLowerCase();
    return uname === 'jhenifer' || uname === 'adm@tecfag.com.br' || uname.startsWith('jhenifer') || uemail === 'adm@tecfag.com.br';
}

// POST /api/supply-chain/orders/:id/eadi-audit - Ajuste rápido de inventário / saldo físico do EADI (Etapa 1)
app.post('/api/supply-chain/orders/:id/eadi-audit', authenticateToken, restrictToSupplyChain, async (req, res) => {
    if (isRestrictedFromManualEadiAudit(req.user)) {
        return res.status(403).json({
            error: 'Ajuste manual de saldo não permitido para o seu usuário. A baixa de máquinas do EADI é realizada somente através de D.I. / DUIMP.'
        });
    }

    const orderId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';
    const {
        items,
        eadi_entry_date,
        eadi_da_number,
        move_to_eadi,
        auto_complete_if_zero,
        reason
    } = req.body;

    try {
        const order = await resolveOrMaterializeStockOrder(orderId, user);
        if (!order) {
            return res.status(404).json({ error: 'Ordem / Container não encontrado.' });
        }

        const orderItems = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ?', [order.id]);
        if (!orderItems || orderItems.length === 0) {
            return res.status(400).json({ error: 'Nenhum item encontrado nesta ordem.' });
        }

        // Buscar baixas já registradas para cada item
        const clearances = await dbAll(`
            SELECT ci.order_item_id, SUM(ci.qty_cleared) as total_cleared
            FROM stock_eadi_clearance_items ci
            JOIN stock_eadi_clearances c ON ci.clearance_id = c.id
            WHERE c.order_id = ?
            GROUP BY ci.order_item_id
        `, [order.id]);
        const clearedMap = {};
        clearances.forEach(c => clearedMap[c.order_item_id] = c.total_cleared || 0);

        let totalAdjustedDifference = 0;
        let finalContainerBalance = 0;
        const clearanceItemsToInsert = [];
        let reversedAnyAjuste = false;

        // Atualizar cada item recebido
        for (const it of (items || [])) {
            const orig = orderItems.find(o => o.id === parseInt(it.order_item_id));
            if (!orig) continue;

            const currentAdmitted = orig.qty_eadi_admitted > 0 ? orig.qty_eadi_admitted : (orig.qty_shipped > 0 ? orig.qty_shipped : orig.qty_ordered);
            const currentCleared = clearedMap[orig.id] || 0;
            const currentBalance = Math.max(0, currentAdmitted - currentCleared);

            const targetBalance = Math.max(0, parseInt(it.new_balance) >= 0 ? parseInt(it.new_balance) : currentBalance);
            finalContainerBalance += targetBalance;

            const delta = targetBalance - currentBalance;
            totalAdjustedDifference += delta;

            if (delta < 0) {
                // O saldo físico real é MENOR que o do sistema (máquinas foram baixadas no passado)
                const qtyToClear = Math.abs(delta);
                if (!orig.qty_eadi_admitted || orig.qty_eadi_admitted <= 0) {
                    await dbRun('UPDATE stock_order_items SET qty_eadi_admitted = ? WHERE id = ?', [currentAdmitted, orig.id]);
                }
                clearanceItemsToInsert.push({
                    order_item_id: orig.id,
                    sku: orig.sku,
                    qty_cleared: qtyToClear,
                    unit_price_fob: orig.unit_price_fob || 0.0
                });
            } else if (delta > 0) {
                // Antes de inflar qty_eadi_admitted, estornar eventuais baixas manuais (AJUSTE-INVENTARIO) anteriores deste item
                let remainingToRestore = delta;
                const manualAdjustRows = await dbAll(
                    `SELECT ci.id, ci.qty_cleared, ci.unit_price_fob
                     FROM stock_eadi_clearance_items ci
                     JOIN stock_eadi_clearances c ON ci.clearance_id = c.id
                     WHERE c.order_id = ? AND ci.order_item_id = ? AND c.di_number = 'AJUSTE-INVENTARIO'
                     ORDER BY ci.id DESC`,
                    [order.id, orig.id]
                );
                let restoredFromManual = 0;
                for (const mRow of manualAdjustRows) {
                    if (remainingToRestore <= 0) break;
                    const rowQty = parseInt(mRow.qty_cleared) || 0;
                    if (rowQty <= remainingToRestore) {
                        await dbRun('DELETE FROM stock_eadi_clearance_items WHERE id = ?', [mRow.id]);
                        remainingToRestore -= rowQty;
                        restoredFromManual += rowQty;
                        reversedAnyAjuste = true;
                    } else {
                        const updatedQty = rowQty - remainingToRestore;
                        const uFob = parseFloat(mRow.unit_price_fob) || 0;
                        await dbRun(
                            'UPDATE stock_eadi_clearance_items SET qty_cleared = ?, total_price_fob = ? WHERE id = ?',
                            [updatedQty, updatedQty * uFob, mRow.id]
                        );
                        restoredFromManual += remainingToRestore;
                        remainingToRestore = 0;
                        reversedAnyAjuste = true;
                    }
                }
                const effectiveClearedAfterUndo = Math.max(0, currentCleared - restoredFromManual);
                const newAdmitted = effectiveClearedAfterUndo + targetBalance;
                await dbRun('UPDATE stock_order_items SET qty_eadi_admitted = ? WHERE id = ?', [newAdmitted, orig.id]);
            } else {
                if (!orig.qty_eadi_admitted || orig.qty_eadi_admitted <= 0) {
                    await dbRun('UPDATE stock_order_items SET qty_eadi_admitted = ? WHERE id = ?', [currentAdmitted, orig.id]);
                }
            }
        }

        if (reversedAnyAjuste) {
            await dbRun(
                `DELETE FROM stock_eadi_clearances
                 WHERE order_id = ? AND di_number = 'AJUSTE-INVENTARIO'
                   AND NOT EXISTS (SELECT 1 FROM stock_eadi_clearance_items ci WHERE ci.clearance_id = stock_eadi_clearances.id)`,
                [order.id]
            );
        }

        // Se houver itens a baixar por ajuste histórico
        if (clearanceItemsToInsert.length > 0) {
            const diDate = eadi_entry_date || order.eadi_entry_date || new Date().toISOString().split('T')[0];
            const clRes = await dbRun(`
                INSERT INTO stock_eadi_clearances (
                    order_id, di_number, di_date, exchange_rate, total_tax_paid,
                    notes, created_by, created_at, destination_type
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                order.id,
                'AJUSTE-INVENTARIO',
                diDate,
                1.0,
                0.0,
                (reason || 'Inventário de Abertura / Ajuste de Saldo Físico EADI').trim(),
                user,
                new Date().toISOString(),
                'DOCA_TECFAG'
            ]);

            const clearanceId = clRes.lastID;
            for (const cit of clearanceItemsToInsert) {
                await dbRun(`
                    INSERT INTO stock_eadi_clearance_items (
                        clearance_id, order_item_id, sku, qty_cleared, unit_price_fob, total_price_fob
                    ) VALUES (?, ?, ?, ?, ?, ?)
                `, [
                    clearanceId,
                    cit.order_item_id,
                    cit.sku,
                    cit.qty_cleared,
                    cit.unit_price_fob,
                    cit.qty_cleared * cit.unit_price_fob
                ]);
            }
        }

        // Atualizar metadados do container (datas, D.A. e etapa se solicitado)
        let newStage = order.stage;
        let newRegime = order.customs_regime;

        if (move_to_eadi && order.stage !== 'ENTREPOSTADO_EADI') {
            newStage = 'ENTREPOSTADO_EADI';
            newRegime = 'EADI_BAURU';
        }

        // Se o saldo final do container zerou e foi solicitado auto_complete
        if (finalContainerBalance === 0 && (auto_complete_if_zero || order.stage === 'ENTREPOSTADO_EADI')) {
            newStage = 'DOCA_GALPAO';
        }

        const newEntryDate = eadi_entry_date !== undefined ? eadi_entry_date : order.eadi_entry_date;
        const newDaNumber = eadi_da_number !== undefined ? eadi_da_number : order.eadi_da_number;

        await dbRun(`
            UPDATE stock_orders SET 
                stage = ?, customs_regime = ?, eadi_entry_date = ?, eadi_da_number = ?,
                actual_arrival_date = CASE WHEN ? = 'DOCA_GALPAO' AND actual_arrival_date IS NULL THEN date('now') ELSE actual_arrival_date END,
                updated_at = ?
            WHERE id = ?
        `, [
            newStage,
            newRegime,
            newEntryDate,
            newDaNumber,
            newStage,
            new Date().toISOString(),
            order.id
        ]);

        // Registrar no log do sistema
        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            new Date().toISOString(),
            '#38bdf8',
            `<strong>[EADI BAURU]</strong> Inventário/Ajuste de saldo físico realizado para o container <strong>${order.po_number}</strong> (${order.container_id || 'S/N'}) por ${user}. Saldo resultante: <strong>${finalContainerBalance} máquina(s)</strong>.`
        ]);

        res.json({
            success: true,
            order_id: order.id,
            final_balance: finalContainerBalance,
            stage: newStage,
            message: `Saldo atualizado com sucesso! Restam ${finalContainerBalance} máquina(s) neste container.`
        });
    } catch (err) {
        console.error('Erro ao ajustar inventário EADI:', err);
        res.status(500).json({ error: 'Erro ao processar ajuste de inventário: ' + err.message });
    }
});

// GET /api/supply-chain/eadi/inventory - Visão consolidada de todas as máquinas armazenadas no EADI Bauru
app.get('/api/supply-chain/eadi/inventory', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const rows = await dbAll(`
            SELECT 
                soi.id as order_item_id,
                soi.order_id,
                soi.sku,
                soi.description,
                soi.qty_ordered,
                soi.qty_shipped,
                soi.qty_eadi_admitted,
                soi.unit_price_fob,
                soi.total_price_fob,
                so.po_number,
                so.supplier_id,
                so.supplier_name,
                so.invoice_number,
                so.container_id,
                so.eadi_entry_date,
                so.eadi_da_number,
                so.stage,
                so.currency,
                so.total_fob_value as order_total_fob
            FROM stock_order_items soi
            JOIN stock_orders so ON soi.order_id = so.id
            WHERE so.stage = 'ENTREPOSTADO_EADI'
            ORDER BY so.eadi_entry_date ASC, soi.sku ASC
        `);

        const clearances = await dbAll(`
            SELECT ci.order_item_id, SUM(ci.qty_cleared) as total_cleared
            FROM stock_eadi_clearance_items ci
            GROUP BY ci.order_item_id
        `);
        const clearedMap = {};
        clearances.forEach(c => clearedMap[c.order_item_id] = c.total_cleared || 0);

        // Pré-calcular total admitido por ordem para fallback proporcional caso todos os itens estejam com unit_price_fob = 0
        const orderStatsMap = {};
        for (const r of rows) {
            const adm = r.qty_eadi_admitted > 0 ? r.qty_eadi_admitted : (r.qty_shipped > 0 ? r.qty_shipped : r.qty_ordered);
            if (!orderStatsMap[r.order_id]) {
                orderStatsMap[r.order_id] = { totalAdmitted: 0, anyItemHasPrice: false };
            }
            orderStatsMap[r.order_id].totalAdmitted += adm;
            if ((parseFloat(r.unit_price_fob) > 0) || (parseFloat(r.total_price_fob) > 0)) {
                orderStatsMap[r.order_id].anyItemHasPrice = true;
            }
        }

        const now = new Date();
        const inventory = [];
        let totalMachines = 0;
        let totalFob = 0;
        const containersSet = new Set();
        let nearExpiryCount = 0;
        let criticalExpiryCount = 0;

        for (const r of rows) {
            const admitted = r.qty_eadi_admitted > 0 ? r.qty_eadi_admitted : (r.qty_shipped > 0 ? r.qty_shipped : r.qty_ordered);
            const cleared = clearedMap[r.order_item_id] || 0;
            const balance = Math.max(0, admitted - cleared);

            let unitFob = parseFloat(r.unit_price_fob) || 0;
            if (unitFob <= 0 && parseFloat(r.total_price_fob) > 0) {
                unitFob = parseFloat(r.total_price_fob) / (r.qty_ordered > 0 ? r.qty_ordered : (admitted || 1));
            } else if (unitFob <= 0 && orderStatsMap[r.order_id] && !orderStatsMap[r.order_id].anyItemHasPrice && parseFloat(r.order_total_fob) > 0 && orderStatsMap[r.order_id].totalAdmitted > 0) {
                unitFob = parseFloat(r.order_total_fob) / orderStatsMap[r.order_id].totalAdmitted;
            }

            if (balance > 0) {
                let daysInEadi = 0;
                if (r.eadi_entry_date) {
                    const entry = new Date(r.eadi_entry_date + 'T00:00:00');
                    daysInEadi = Math.max(0, Math.floor((now - entry) / (1000 * 60 * 60 * 24)));
                }

                if (daysInEadi >= 270) criticalExpiryCount++;
                else if (daysInEadi >= 180) nearExpiryCount++;

                totalMachines += balance;
                totalFob += balance * unitFob;
                if (r.container_id || r.po_number) containersSet.add(r.container_id || r.po_number);

                inventory.push({
                    order_item_id: r.order_item_id,
                    order_id: r.order_id,
                    po_number: r.po_number,
                    supplier_id: r.supplier_id,
                    supplier_name: r.supplier_name,
                    invoice_number: r.invoice_number,
                    container_id: r.container_id || 'S/N',
                    eadi_da_number: r.eadi_da_number || 'Pendente',
                    eadi_entry_date: r.eadi_entry_date,
                    days_in_eadi: daysInEadi,
                    sku: r.sku,
                    description: r.description,
                    qty_admitted: admitted,
                    qty_cleared: cleared,
                    qty_balance: balance,
                    unit_price_fob: unitFob,
                    total_fob_balance: balance * unitFob,
                    currency: r.currency || 'USD'
                });
            }
        }

        res.json({
            inventory,
            stats: {
                total_machines_in_eadi: totalMachines,
                total_fob_in_eadi: totalFob,
                total_containers_in_eadi: containersSet.size,
                near_expiry_count: nearExpiryCount,
                critical_expiry_count: criticalExpiryCount
            }
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao carregar inventário do EADI: ' + err.message });
    }
});

// GET /api/supply-chain/eadi/supplier-balances - Saldo líquido consolidado por Fornecedor Internacional no EADI
app.get('/api/supply-chain/eadi/supplier-balances', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const includeZero = req.query.include_zero === '1' || req.query.include_zero === 'true';
        const whereClause = includeZero
            ? `(so.stage = 'ENTREPOSTADO_EADI' OR so.customs_regime = 'EADI_BAURU') AND so.stage != 'CANCELADO'`
            : `so.stage = 'ENTREPOSTADO_EADI'`;

        const [rows, clearances, officialSuppliers] = await Promise.all([
            dbAll(`
                SELECT 
                    soi.id as order_item_id,
                    soi.order_id,
                    soi.sku,
                    soi.description,
                    soi.qty_ordered,
                    soi.qty_shipped,
                    soi.qty_eadi_admitted,
                    soi.unit_price_fob,
                    soi.total_price_fob,
                    so.po_number,
                    so.supplier_id,
                    so.supplier_name,
                    so.invoice_number,
                    so.container_id,
                    so.eadi_entry_date,
                    so.stage,
                    so.currency,
                    so.total_fob_value as order_total_fob
                FROM stock_order_items soi
                JOIN stock_orders so ON soi.order_id = so.id
                WHERE ${whereClause}
                ORDER BY so.supplier_name ASC, so.invoice_number ASC
            `),
            dbAll(`
                SELECT ci.order_item_id, SUM(ci.qty_cleared) as total_cleared
                FROM stock_eadi_clearance_items ci
                GROUP BY ci.order_item_id
            `),
            dbAll(`SELECT id, name, currency FROM stock_suppliers`)
        ]);

        const clearedMap = {};
        clearances.forEach(c => clearedMap[c.order_item_id] = c.total_cleared || 0);

        const normFull = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const normCore = (s) => String(s || '').toLowerCase()
            .replace(/\b(co|ltd|limited|group|inc|corp|corporation)\b/gi, '')
            .replace(/[^a-z0-9]/g, '');

        const officialById = {};
        const officialByFull = {};
        const officialByCore = {};
        (officialSuppliers || []).forEach(s => {
            officialById[s.id] = s;
            const nf = normFull(s.name);
            const nc = normCore(s.name);
            if (nf) officialByFull[nf] = s;
            if (nc && nc.length >= 5) officialByCore[nc] = s;
        });

        const resolveCanonicalSupplier = (suppId, suppName) => {
            if (suppId && officialById[suppId]) {
                const s = officialById[suppId];
                return { key: `ID_${s.id}`, id: s.id, name: s.name };
            }
            const nf = normFull(suppName);
            if (nf && officialByFull[nf]) {
                const s = officialByFull[nf];
                return { key: `ID_${s.id}`, id: s.id, name: s.name };
            }
            const nc = normCore(suppName);
            if (nc && nc.length >= 5 && officialByCore[nc]) {
                const s = officialByCore[nc];
                return { key: `ID_${s.id}`, id: s.id, name: s.name };
            }
            const cleanDisplay = (suppName || '').trim() || 'Fornecedor Não Identificado';
            return { key: `NAME_${nf || 'unknown'}`, id: suppId || null, name: cleanDisplay };
        };

        // Pré-calcular total admitido por ordem para fallback proporcional caso todos os itens estejam com unit_price_fob = 0
        const orderStatsMap = {};
        for (const r of rows) {
            const adm = r.qty_eadi_admitted > 0 ? r.qty_eadi_admitted : (r.qty_shipped > 0 ? r.qty_shipped : r.qty_ordered);
            if (!orderStatsMap[r.order_id]) {
                orderStatsMap[r.order_id] = { totalAdmitted: 0, anyItemHasPrice: false };
            }
            orderStatsMap[r.order_id].totalAdmitted += adm;
            if ((parseFloat(r.unit_price_fob) > 0) || (parseFloat(r.total_price_fob) > 0)) {
                orderStatsMap[r.order_id].anyItemHasPrice = true;
            }
        }

        const supplierMap = {};

        for (const r of rows) {
            const admitted = r.qty_eadi_admitted > 0 ? r.qty_eadi_admitted : (r.qty_shipped > 0 ? r.qty_shipped : r.qty_ordered);
            const cleared = clearedMap[r.order_item_id] || 0;
            const balance = Math.max(0, admitted - cleared);

            let unitFob = parseFloat(r.unit_price_fob) || 0;
            if (unitFob <= 0 && parseFloat(r.total_price_fob) > 0) {
                unitFob = parseFloat(r.total_price_fob) / (r.qty_ordered > 0 ? r.qty_ordered : (admitted || 1));
            } else if (unitFob <= 0 && orderStatsMap[r.order_id] && !orderStatsMap[r.order_id].anyItemHasPrice && parseFloat(r.order_total_fob) > 0 && orderStatsMap[r.order_id].totalAdmitted > 0) {
                unitFob = parseFloat(r.order_total_fob) / orderStatsMap[r.order_id].totalAdmitted;
            }

            const itemFobAdmitted = admitted * unitFob;
            const itemFobCleared = cleared * unitFob;
            const itemFobBalance = balance * unitFob;

            const canonSupp = resolveCanonicalSupplier(r.supplier_id, r.supplier_name);
            if (!supplierMap[canonSupp.key]) {
                supplierMap[canonSupp.key] = {
                    supplier_id: canonSupp.id,
                    supplier_name: canonSupp.name,
                    currency: r.currency || 'USD',
                    total_machines_admitted: 0,
                    total_machines_cleared: 0,
                    total_machines_balance: 0,
                    total_fob_admitted: 0,
                    total_fob_cleared: 0,
                    net_balance_fob: 0,
                    invoices: {}
                };
            }

            const supp = supplierMap[canonSupp.key];
            const invKey = `ORD_${r.order_id}`;
            if (!supp.invoices[invKey]) {
                supp.invoices[invKey] = {
                    order_id: r.order_id,
                    po_number: r.po_number,
                    invoice_number: r.invoice_number,
                    container_id: r.container_id,
                    eadi_entry_date: r.eadi_entry_date,
                    stage: r.stage,
                    machines_admitted: 0,
                    machines_cleared: 0,
                    machines_balance: 0,
                    fob_admitted: 0,
                    fob_cleared: 0,
                    net_balance_fob: 0,
                    items: []
                };
            }

            const inv = supp.invoices[invKey];
            inv.machines_admitted += admitted;
            inv.machines_cleared += cleared;
            inv.machines_balance += balance;
            inv.fob_admitted += itemFobAdmitted;
            inv.fob_cleared += itemFobCleared;
            inv.net_balance_fob += itemFobBalance;

            if (balance > 0) {
                inv.items.push({
                    sku: r.sku,
                    description: r.description,
                    admitted,
                    cleared,
                    balance,
                    unit_price_fob: unitFob,
                    net_fob: itemFobBalance
                });
            }
        }

        // Consolidar lista de fornecedores filtrando invoices/fornecedores já zerados por padrão
        const suppliersList = [];
        for (const s of Object.values(supplierMap)) {
            let invList = Object.values(s.invoices);
            if (!includeZero) {
                invList = invList.filter(inv => inv.machines_balance > 0 || inv.net_balance_fob > 0.005);
            }
            if (!includeZero && invList.length === 0) {
                continue;
            }

            s.invoicesList = invList;
            s.invoicesCount = invList.length;
            s.total_machines_admitted = invList.reduce((acc, i) => acc + i.machines_admitted, 0);
            s.total_machines_cleared = invList.reduce((acc, i) => acc + i.machines_cleared, 0);
            s.total_machines_balance = invList.reduce((acc, i) => acc + i.machines_balance, 0);
            s.total_fob_admitted = invList.reduce((acc, i) => acc + i.fob_admitted, 0);
            s.total_fob_cleared = invList.reduce((acc, i) => acc + i.fob_cleared, 0);
            s.net_balance_fob = invList.reduce((acc, i) => acc + i.net_balance_fob, 0);
            delete s.invoices;

            if (includeZero || s.total_machines_balance > 0 || s.net_balance_fob > 0.005) {
                suppliersList.push(s);
            }
        }

        // Ordenar por maior saldo líquido
        suppliersList.sort((a, b) => b.net_balance_fob - a.net_balance_fob);

        const grandTotals = {
            total_suppliers: suppliersList.length,
            total_invoices: suppliersList.reduce((sum, s) => sum + s.invoicesCount, 0),
            total_machines_balance: suppliersList.reduce((sum, s) => sum + s.total_machines_balance, 0),
            total_fob_admitted: suppliersList.reduce((sum, s) => sum + s.total_fob_admitted, 0),
            total_fob_cleared: suppliersList.reduce((sum, s) => sum + s.total_fob_cleared, 0),
            total_net_balance_fob: suppliersList.reduce((sum, s) => sum + s.net_balance_fob, 0)
        };

        res.json({
            suppliers: suppliersList,
            grandTotals
        });
    } catch (err) {
        console.error('[SUPPLIER BALANCES ERROR]', err);
        res.status(500).json({ error: 'Erro ao calcular saldos por fornecedor: ' + err.message });
    }
});

// GET /api/supply-chain/eadi/containers - Lista containers com mercadorias e saldos disponíveis no EADI Bauru
app.get('/api/supply-chain/eadi/containers', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const whereStage = req.query.all === 'true'
            ? `(stage = 'ENTREPOSTADO_EADI' OR customs_regime = 'EADI_BAURU') AND stage != 'CANCELADO'`
            : `stage = 'ENTREPOSTADO_EADI'`;
        const orders = await dbAll(`
            SELECT id, po_number, container_id, supplier_id, supplier_name,
                   invoice_number, invoice_date, currency, stage, customs_regime,
                   eadi_da_number, dta_number, bl_number, origin_port, destination_port,
                   eadi_entry_date, notes
            FROM stock_orders
            WHERE ${whereStage}
            ORDER BY eadi_entry_date DESC, id DESC
        `);

        const clearanceRows = await dbAll(`
            SELECT ci.order_item_id, SUM(ci.qty_cleared) as total_cleared
            FROM stock_eadi_clearance_items ci
            GROUP BY ci.order_item_id
        `);
        const clearedMap = {};
        clearanceRows.forEach(c => clearedMap[c.order_item_id] = c.total_cleared || 0);

        const result = [];
        for (const o of orders) {
            const items = await dbAll(`
                SELECT id, order_id, sku, description, qty_ordered, qty_shipped,
                       qty_eadi_admitted, unit_price_fob, total_price_fob, ncm
                FROM stock_order_items
                WHERE order_id = ?
                ORDER BY id ASC
            `, [o.id]);

            let containerBalance = 0;
            const processedItems = items.map(it => {
                const admitted = it.qty_eadi_admitted > 0 ? it.qty_eadi_admitted : (it.qty_shipped > 0 ? it.qty_shipped : it.qty_ordered);
                const cleared = clearedMap[it.id] || 0;
                const balance = Math.max(0, admitted - cleared);
                containerBalance += balance;
                return {
                    id: it.id,
                    order_id: it.order_id,
                    sku: it.sku,
                    description: it.description || '',
                    ncm: it.ncm || skuNcmMap[it.sku] || '',
                    qty_ordered: it.qty_ordered,
                    qty_admitted: admitted,
                    qty_cleared: cleared,
                    qty_balance: balance,
                    unit_price_fob: it.unit_price_fob || 0.0,
                    total_price_fob: balance * (it.unit_price_fob || 0.0)
                };
            });

            // Adiciona se houver saldo disponível ou se requisitado todos
            if (containerBalance > 0 || req.query.all === 'true') {
                result.push({
                    ...o,
                    container_id: o.container_id || 'S/N',
                    eadi_da_number: o.eadi_da_number || 'Pendente',
                    total_balance_units: containerBalance,
                    items: processedItems
                });
            }
        }

        res.json({ containers: result });
    } catch (err) {
        console.error('[EADI CONTAINERS ERROR]', err);
        res.status(500).json({ error: 'Erro ao listar containers do EADI: ' + err.message });
    }
});

// POST /api/supply-chain/eadi/export-clearance-spreadsheet - Gera e exporta planilha XLSX de instrução de desembaraço fracionado
app.post('/api/supply-chain/eadi/export-clearance-spreadsheet', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const { order_id, items, notes } = req.body;
        if (!order_id) {
            return res.status(400).json({ error: 'Identificação da Ordem / Container é obrigatória.' });
        }
        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'Nenhum item selecionado para exportação.' });
        }

        const order = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [order_id]);
        if (!order) {
            return res.status(404).json({ error: 'Ordem / Container não encontrado.' });
        }

        // Atualizar NCMs no banco caso o usuário tenha editado/inserido no modal
        for (const it of items) {
            if (it.order_item_id && it.ncm) {
                await dbRun('UPDATE stock_order_items SET ncm = ? WHERE id = ?', [String(it.ncm).trim(), it.order_item_id]);
            }
        }

        const todayStr = new Date().toLocaleDateString('pt-BR');
        const containerLabel = order.container_id || order.po_number || `ORD-${order.id}`;

        // Construir matriz de dados para a planilha oficial
        const sheetData = [
            ['TECFAG INDUSTRIAL LTDA - INSTRUÇÃO DE NACIONALIZAÇÃO FRACIONADA'],
            ['PORTO SECO / ENTREPOSTO ADUANEIRO (EADI BAURU) - REGIME ESPECIAL'],
            [],
            ['DADOS DO EMBARQUE / CONTAINER:', '', 'DADOS ADUANEIROS / REFERÊNCIA:', '', 'DATA DE SOLICITAÇÃO:'],
            [`Container: ${containerLabel}`, '', `D.A. (Declaração Admissão): ${order.eadi_da_number || 'Pendente'}`, '', `Emissão: ${todayStr}`],
            [`Ordem de Compra / PO: ${order.po_number || '-'}`, '', `DTA: ${order.dta_number || 'Pendente'}`, '', `Moeda: ${order.currency || 'USD'}`],
            [`Fornecedor: ${order.supplier_name || '-'}`, '', `Conhecimento B/L: ${order.bl_number || '-'}`, '', `Entrada EADI: ${order.eadi_entry_date ? new Date(order.eadi_entry_date + 'T00:00:00').toLocaleDateString('pt-BR') : '-'}`],
            [`Invoice Internacional: ${order.invoice_number || '-'}`, '', `Porto de Origem: ${order.origin_port || 'Ningbo, China'}`, '', `Destino: EADI Bauru / Doca Tecfag`],
            [],
            ['ITENS SELECIONADOS PARA DESEMBARAÇO FRACIONADO (DESTE CONTAINER):'],
            ['Item', 'Container', 'D.A. EADI', 'Código SKU / Modelo', 'Descrição Comercial da Máquina', 'NCM', 'Qtd a Nacionalizar', 'Valor Unit. FOB (USD)', 'Valor Total FOB (USD)']
        ];

        let totalQty = 0;
        let totalFob = 0;

        items.forEach((it, idx) => {
            const qty = parseInt(it.qty_to_clear) || 0;
            const unitFob = parseFloat(it.unit_price_fob) || 0;
            const subtotalFob = qty * unitFob;
            totalQty += qty;
            totalFob += subtotalFob;

            sheetData.push([
                idx + 1,
                containerLabel,
                order.eadi_da_number || 'Pendente',
                it.sku || '',
                it.description || '',
                it.ncm || '',
                qty,
                unitFob,
                subtotalFob
            ]);
        });

        sheetData.push([]);
        sheetData.push([
            'TOTAL GERAL:',
            '',
            '',
            '',
            '',
            '',
            totalQty,
            '',
            totalFob
        ]);

        if (notes && String(notes).trim()) {
            sheetData.push([]);
            sheetData.push(['INSTRUÇÕES / OBSERVAÇÕES PARA O DESPACHANTE:']);
            sheetData.push([String(notes).trim()]);
        }

        // Criar pasta de trabalho XLSX
        const wb = xlsx.utils.book_new();
        const ws = xlsx.utils.aoa_to_sheet(sheetData);

        // Definir larguras de colunas ideais
        ws['!cols'] = [
            { wch: 8 },  // Item
            { wch: 18 }, // Container
            { wch: 20 }, // D.A. EADI
            { wch: 20 }, // SKU
            { wch: 45 }, // Descricao
            { wch: 14 }, // NCM
            { wch: 18 }, // Qtd a Nacionalizar
            { wch: 22 }, // Unit FOB
            { wch: 24 }  // Total FOB
        ];

        const cleanName = containerLabel.replace(/[^a-zA-Z0-9_-]/g, '_');
        const filename = `Instrucao_Desembaraco_${cleanName}_${new Date().toISOString().split('T')[0]}.xlsx`;

        xlsx.utils.book_append_sheet(wb, ws, "Desembaraco_Fracionado");
        const fileBuffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Content-Length', fileBuffer.length);
        res.send(fileBuffer);
    } catch (err) {
        console.error('[EXPORT CLEARANCE SPREADSHEET ERROR]', err);
        res.status(500).json({ error: 'Erro ao gerar planilha de desembaraço: ' + err.message });
    }
});

// GET /api/supply-chain/projects-lookup - Lista rápida de projetos ativos para vinculação
app.get('/api/supply-chain/projects-lookup', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const projects = await dbAll(`
            SELECT code, client, project_name, sku, fase
            FROM projects
            WHERE fase < 6
            ORDER BY rowid DESC
            LIMIT 100
        `);
        res.json(projects);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao buscar projetos: ' + err.message });
    }
});

// POST /api/supply-chain/orders/:id/reconcile - Conciliação de Carga & Rollover Automático de Saldo
app.post('/api/supply-chain/orders/:id/reconcile', authenticateToken, restrictToSupplyChain, supplyChainUpload.single('packing_list_file'), async (req, res) => {
    const orderId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';
    
    try {
        const order = await resolveOrMaterializeStockOrder(orderId, user);
        if (!order) {
            return res.status(404).json({ error: 'Ordem de importação não encontrada.' });
        }
        const realId = order.id;

        let itemsData = [];
        if (req.body.items) {
            try {
                itemsData = typeof req.body.items === 'string' ? JSON.parse(req.body.items) : req.body.items;
            } catch(e) {
                return res.status(400).json({ error: 'Formato inválido de itens recebidos.' });
            }
        }

        const existingItems = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ?', [realId]);
        const backorderItems = [];
        let newTotalFob = 0;

        for (const item of itemsData) {
            const sku = (item.sku || '').trim().toUpperCase();
            const qtyShipped = parseInt(item.qty_shipped) || 0;
            const unitPrice = parseFloat(item.unit_price_fob) || 0;
            const description = item.description || '';

            const origItem = existingItems.find(ei => ei.sku.toUpperCase() === sku);

            if (origItem) {
                const qtyOrdered = origItem.qty_ordered;
                const qtyBackorder = Math.max(0, qtyOrdered - qtyShipped);
                const status = qtyShipped >= qtyOrdered ? 'SHIPPED' : (qtyShipped > 0 ? 'PARTIALLY_SHIPPED' : 'BACKORDERED');
                const totalPrice = qtyShipped * (unitPrice || origItem.unit_price_fob);
                newTotalFob += totalPrice;

                await dbRun(`UPDATE stock_order_items SET 
                    qty_shipped = ?, qty_backorder = ?, unit_price_fob = ?, total_price_fob = ?, status = ?
                    WHERE id = ?`, [
                    qtyShipped, qtyBackorder, unitPrice || origItem.unit_price_fob, totalPrice, status, origItem.id
                ]);

                if (qtyBackorder > 0) {
                    backorderItems.push({
                        sku: origItem.sku,
                        description: origItem.description,
                        qty: qtyBackorder,
                        unit_price_fob: unitPrice || origItem.unit_price_fob,
                        total_price_fob: qtyBackorder * (unitPrice || origItem.unit_price_fob),
                        origin_order_id: order.id,
                        origin_item_id: origItem.id
                    });
                }
            } else {
                const totalPrice = qtyShipped * unitPrice;
                newTotalFob += totalPrice;
                await dbRun(`INSERT INTO stock_order_items (
                    order_id, sku, description, qty_ordered, qty_shipped, qty_backorder, unit_price_fob, total_price_fob, status, notes, created_at
                ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'SHIPPED', 'Item extra adicionado na estufagem/embarque', ?)`, [
                    realId, sku, description, qtyShipped, qtyShipped, unitPrice, totalPrice, new Date().toISOString()
                ]);
            }
        }

        let packingListPath = order.packing_list_file_path;
        if (req.file) {
            packingListPath = 'uploads/' + req.file.filename;
        }

        await dbRun(`UPDATE stock_orders SET 
            total_fob_value = ?,
            stage = CASE WHEN stage = 'PO_EMITIDA' OR stage = 'EM_FABRICACAO' THEN 'PACKING_LIST_EMBARQUE' ELSE stage END,
            packing_list_file_path = ?,
            updated_at = ?
            WHERE id = ?`, [
            newTotalFob, packingListPath, new Date().toISOString(), realId
        ]);

        let rolloverTargetOrder = null;
        if (backorderItems.length > 0) {
            const nextOpenOrder = await dbGet(`
                SELECT * FROM stock_orders 
                WHERE supplier_name = ? AND id != ? AND stage IN ('PO_EMITIDA', 'EM_FABRICACAO')
                ORDER BY id ASC LIMIT 1
            `, [order.supplier_name, realId]);

            let targetOrderId = null;

            if (nextOpenOrder) {
                targetOrderId = nextOpenOrder.id;
                rolloverTargetOrder = nextOpenOrder;
            } else {
                const year = new Date().getFullYear();
                const cleanSupp = (order.supplier_name || 'SUPP').replace(/[^a-zA-Z0-9]/g, '').substring(0, 4).toUpperCase();
                const rolloverPo = `PO-${year}-${cleanSupp}-SALDO-${Date.now().toString().slice(-4)}`;
                
                const supplier = order.supplier_id ? await dbGet('SELECT * FROM stock_suppliers WHERE id = ?', [order.supplier_id]) : null;
                const dates = calculateOrderDates({ invoice_date: new Date().toISOString().split('T')[0] }, supplier);

                const newOrderRes = await dbRun(`INSERT INTO stock_orders (
                    po_number, supplier_id, supplier_name, currency, stage, 
                    fabrication_start_date, fabrication_end_date, etd_date, eta_port_date, eta_warehouse_date,
                    payment_terms_type, notes, is_rollover_order, created_by, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'PO_EMITIDA', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`, [
                    rolloverPo, order.supplier_id, order.supplier_name, order.currency,
                    dates.fabrication_start_date, dates.fabrication_end_date, dates.etd_date, dates.eta_port_date, dates.eta_warehouse_date,
                    order.payment_terms_type, `Container/PO gerada automaticamente com saldo de máquinas não embarcadas da PO ${order.po_number}`,
                    user, new Date().toISOString(), new Date().toISOString()
                ]);
                targetOrderId = newOrderRes.lastID;
                rolloverTargetOrder = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [targetOrderId]);
            }

            for (const bo of backorderItems) {
                const destItem = await dbGet('SELECT * FROM stock_order_items WHERE order_id = ? AND sku = ?', [targetOrderId, bo.sku]);
                if (destItem) {
                    const updatedQty = destItem.qty_ordered + bo.qty;
                    const updatedTotal = updatedQty * bo.unit_price_fob;
                    await dbRun(`UPDATE stock_order_items SET 
                        qty_ordered = ?, total_price_fob = ?, origin_order_id = ?, notes = ?
                        WHERE id = ?`, [
                        updatedQty, updatedTotal, order.id, `Inclui ${bo.qty} un transferidas da PO ${order.po_number}`, destItem.id
                    ]);
                } else {
                    await dbRun(`INSERT INTO stock_order_items (
                        order_id, sku, description, qty_ordered, qty_shipped, qty_backorder, unit_price_fob, total_price_fob, status, origin_order_id, notes, created_at
                    ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, 'ORDERED', ?, ?, ?)`, [
                        targetOrderId, bo.sku, bo.description, bo.qty, bo.unit_price_fob, bo.total_price_fob, order.id,
                        `Transferido da PO ${order.po_number} (Saldo de Fábrica)`, new Date().toISOString()
                    ]);
                }

                await dbRun('UPDATE stock_order_items SET backorder_order_id = ? WHERE id = ?', [targetOrderId, bo.origin_item_id]);
            }

            const destItemsAll = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ?', [targetOrderId]);
            const destSum = destItemsAll.reduce((sum, it) => sum + (it.qty_ordered * it.unit_price_fob), 0);
            await dbRun('UPDATE stock_orders SET total_fob_value = ?, updated_at = ? WHERE id = ?', [
                destSum, new Date().toISOString(), targetOrderId
            ]);

            await refreshOrderPaymentDates(targetOrderId);
        }

        await refreshOrderPaymentDates(realId);

        const summaryText = backorderItems.length > 0
            ? `Conciliação de carga concluída para <strong>${order.po_number}</strong>. ${backorderItems.length} modelo(s) com saldo não embarcado transferidos automaticamente para <strong>${rolloverTargetOrder ? rolloverTargetOrder.po_number : 'Próxima PO'}</strong>.`
            : `Conciliação de carga concluída para <strong>${order.po_number}</strong>. 100% dos equipamentos conferidos com sucesso.`;

        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            new Date().toISOString(),
            backorderItems.length > 0 ? '#f59e0b' : '#10b981',
            `<strong>[SUPPLY CHAIN]</strong> ${summaryText} (por ${user})`
        ]);

        const updatedOrder = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [realId]);
        const updatedItems = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ?', [realId]);
        const updatedPayments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [realId]);

        res.json({
            success: true,
            order: updatedOrder,
            items: updatedItems,
            payments: updatedPayments,
            backorderItems,
            rolloverOrder: rolloverTargetOrder
        });

    } catch (err) {
        console.error('[RECONCILE ERROR]', err);
        res.status(500).json({ error: 'Erro ao conciliar carga: ' + err.message });
    }
});

// DELETE /api/supply-chain/orders/:id - Exclui ordem de importação
app.delete('/api/supply-chain/orders/:id', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const orderId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';

    try {
        if (typeof orderId === 'string' && orderId.startsWith('PRJ-')) {
            const pCode = orderId.replace('PRJ-', '');
            const shortCode = pCode.replace(/^PRJTEC0+/, 'PRJ');
            const project = await dbGet('SELECT * FROM projects WHERE code = ? OR code = ? OR code LIKE ?', [pCode, shortCode, `%${shortCode}%`]);
            if (project) {
                let chk = {};
                try { chk = project.checklist ? JSON.parse(project.checklist) : {}; } catch(e){}
                chk.import_order_deleted = true;
                chk.import_order_unlinked = true;
                await dbRun('UPDATE projects SET import_stage = NULL, fase = 2, checklist = ?, lastUpdate = ? WHERE code = ?', [
                    JSON.stringify(chk),
                    new Date().toISOString(),
                    project.code
                ]);
            }
            await dbRun('DELETE FROM stock_order_items WHERE order_id IN (SELECT id FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number LIKE ?)', [pCode, shortCode, `%${shortCode}%`]);
            await dbRun('DELETE FROM stock_orders WHERE project_code = ? OR project_code = ? OR po_number LIKE ?', [pCode, shortCode, `%${shortCode}%`]);
            await recordAuditLog(pCode, user, "Card de importação virtual " + orderId + " foi excluído e desvinculado.");
            return res.json({ success: true, message: 'Card de importação desvinculado com sucesso.' });
        }

        const order = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderId]);
        if (!order) {
            return res.status(404).json({ error: 'Ordem não encontrada.' });
        }

        // Se a ordem for a principal do projeto, marca no checklist para não recriar na rotina de sync
        // Se for sub-ordem (fornecedor adicional), apenas remove sem afetar a esteira do projeto
        if (order.project_code && !order.is_sub_order) {
            const shortCode = order.project_code.replace(/^PRJTEC0+/, 'PRJ');
            const project = await dbGet('SELECT * FROM projects WHERE code = ? OR code = ? OR code LIKE ?', [order.project_code, shortCode, `%${shortCode}%`]);
            if (project) {
                let chk = {};
                try { chk = project.checklist ? JSON.parse(project.checklist) : {}; } catch(e){}
                chk.import_order_deleted = true;
                chk.import_order_unlinked = true;
                await dbRun('UPDATE projects SET import_stage = NULL, fase = 2, checklist = ?, lastUpdate = ? WHERE code = ?', [
                    JSON.stringify(chk),
                    new Date().toISOString(),
                    project.code
                ]);
            }
            await recordAuditLog(order.project_code, user, "Ordem de importação principal " + order.po_number + " foi excluída/desvinculada pelo usuário " + user + ".");
        } else if (order.project_code && order.is_sub_order) {
            await recordAuditLog(order.project_code, user, `Ordem de fornecedor adicional ${order.po_number} (${order.supplier_name}) foi excluída.`);
        }

        // Excluir dependências em cascata
        await dbRun('DELETE FROM stock_order_items WHERE order_id = ?', [orderId]);
        await dbRun('DELETE FROM stock_order_payments WHERE order_id = ?', [orderId]);
        await dbRun('DELETE FROM stock_eadi_clearances WHERE order_id = ?', [orderId]);
        await dbRun('DELETE FROM stock_orders WHERE id = ?', [orderId]);

        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            new Date().toISOString(),
            '#ef4444',
            `<strong>[SUPPLY CHAIN]</strong> Ordem de importação <strong>${order.po_number}</strong> (${order.supplier_name}) foi excluída por <strong>${user}</strong>.`
        ]);

        res.json({ success: true, message: 'Ordem excluída com sucesso.' });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao excluir ordem: ' + err.message });
    }
});

// GET /api/supply-chain/payments - Lista calendário e fluxo cambial de pagamentos
app.get('/api/supply-chain/payments', authenticateToken, restrictToSupplyChain, async (req, res) => {
    try {
        const payments = await dbAll(`
            SELECT 
                p.*,
                o.po_number,
                o.supplier_name,
                o.stage as order_stage,
                o.container_id,
                o.bl_number,
                o.bl_date,
                o.invoice_number
            FROM stock_order_payments p
            JOIN stock_orders o ON p.order_id = o.id
            WHERE o.stage != 'CANCELADO'
            ORDER BY p.due_date ASC
        `);

        const today = new Date().toISOString().split('T')[0];
        const in7Days = new Date(Date.now() + 7 * 86400000).toISOString().split('T')[0];
        const in30Days = new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0];

        payments.forEach(p => {
            if (p.status === 'PAID') {
                p.urgency = 'PAID';
            } else if (p.due_date < today) {
                p.urgency = 'OVERDUE';
            } else if (p.due_date <= in7Days) {
                p.urgency = 'DUE_7_DAYS';
            } else if (p.due_date <= in30Days) {
                p.urgency = 'DUE_30_DAYS';
            } else {
                p.urgency = 'FUTURE';
            }
        });

        const pendingList = payments.filter(p => p.status !== 'PAID');
        const summary = {
            total_pending_usd: pendingList.filter(p => p.currency === 'USD').reduce((sum, p) => sum + p.amount_currency, 0),
            total_pending_eur: pendingList.filter(p => p.currency === 'EUR').reduce((sum, p) => sum + p.amount_currency, 0),
            overdue_count: pendingList.filter(p => p.urgency === 'OVERDUE').length,
            due_next_7_days_usd: pendingList.filter(p => p.urgency === 'DUE_7_DAYS' && p.currency === 'USD').reduce((sum, p) => sum + p.amount_currency, 0),
            due_next_30_days_usd: pendingList.filter(p => (p.urgency === 'DUE_7_DAYS' || p.urgency === 'DUE_30_DAYS') && p.currency === 'USD').reduce((sum, p) => sum + p.amount_currency, 0)
        };

        res.json({
            payments,
            summary
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao buscar fluxo cambial: ' + err.message });
    }
});

// PUT /api/supply-chain/payments/:id - Atualiza status de liquidação do câmbio / Swift
app.put('/api/supply-chain/payments/:id', authenticateToken, restrictToSupplyChain, supplyChainUpload.single('swift_file'), async (req, res) => {
    const paymentId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';
    const { status, payment_date, exchange_rate_brl, amount_brl, notes, due_date, remove_swift } = req.body;

    try {
        const payment = await dbGet('SELECT p.*, o.po_number, o.project_code FROM stock_order_payments p JOIN stock_orders o ON p.order_id = o.id WHERE p.id = ?', [paymentId]);
        if (!payment) {
            return res.status(404).json({ error: 'Parcela de pagamento não encontrada.' });
        }

        let swiftPath = payment.swift_file_path;
        const isRemovingSwift = remove_swift === true || remove_swift === 'true';

        if (isRemovingSwift) {
            if (payment.swift_file_path) {
                const rel = payment.swift_file_path.replace(/^\//, '');
                const fullPath = path.isAbsolute(rel) ? rel : path.join(__dirname, rel);
                try {
                    if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
                } catch (err) {
                    console.warn('[DELETE SWIFT FILE]', err.message);
                }
            }
            swiftPath = null;
        } else if (req.file) {
            swiftPath = 'uploads/' + req.file.filename;
        }

        // Se anexou arquivo de SWIFT ou selecionou PAID, marca como PAID. Se removeu, volta para PENDING a menos que especificado.
        let newStatus = status || payment.status;
        if (req.file || status === 'PAID') {
            newStatus = 'PAID';
        } else if (isRemovingSwift) {
            newStatus = (status && status !== 'PAID') ? status : 'PENDING';
        }

        const newPaymentDate = newStatus === 'PAID' ? (payment_date || payment.payment_date || new Date().toISOString().split('T')[0]) : null;
        const rate = (isRemovingSwift && newStatus === 'PENDING') ? null : (parseFloat(exchange_rate_brl) || payment.exchange_rate_brl || null);
        const brl = (isRemovingSwift && newStatus === 'PENDING') ? null : (rate ? (parseFloat(amount_brl) || (payment.amount_currency * rate)) : (payment.amount_brl || null));

        await dbRun(`UPDATE stock_order_payments SET 
            status = ?, payment_date = ?, exchange_rate_brl = ?, amount_brl = ?,
            swift_file_path = ?, notes = ?, due_date = COALESCE(?, due_date)
            WHERE id = ?`, [
            newStatus, newPaymentDate, rate, brl, swiftPath, notes !== undefined ? notes : payment.notes, due_date || null, paymentId
        ]);

        if (isRemovingSwift) {
            if (payment.project_code) {
                const otherPaid = await dbGet(`SELECT COUNT(*) as count FROM stock_order_payments p JOIN stock_orders o ON p.order_id = o.id WHERE o.project_code = ? AND p.id != ? AND p.status = 'PAID'`, [payment.project_code, paymentId]);
                if (!otherPaid || otherPaid.count === 0) {
                    const p = await dbGet('SELECT checklist FROM projects WHERE code = ?', [payment.project_code]);
                    if (p) {
                        let chk = {};
                        try { chk = JSON.parse(p.checklist || '{}'); } catch(e) {}
                        chk.swift_pagamento = false;
                        await dbRun('UPDATE projects SET checklist = ?, lastUpdate = ? WHERE code = ?', [JSON.stringify(chk), new Date().toISOString(), payment.project_code]);
                    }
                }
            }

            await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
                new Date().toISOString(),
                '#f59e0b',
                `<strong>[SWIFT EXCLUÍDO]</strong> Comprovante SWIFT da parcela <strong>${payment.description}</strong> da PO <strong>${payment.po_number}</strong> foi excluído e o status retornou para PENDENTE por <strong>${user}</strong>.`
            ]);
        } else if (newStatus === 'PAID' && payment.status !== 'PAID') {
            await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
                new Date().toISOString(),
                '#10b981',
                `<strong>[CÂMBIO LIQUIDADO]</strong> Parcela <strong>${payment.description}</strong> (${payment.currency} ${payment.amount_currency.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}) da PO <strong>${payment.po_number}</strong> marcada como PAGA por <strong>${user}</strong>.`
            ]);
        }

        const updated = await dbGet('SELECT * FROM stock_order_payments WHERE id = ?', [paymentId]);
        res.json(updated);
    } catch (err) {
        res.status(500).json({ error: 'Erro ao atualizar pagamento: ' + err.message });
    }
});

// DELETE /api/supply-chain/payments/:id/swift - Remove o comprovante SWIFT anexado e reverte a parcela para PENDING
app.delete('/api/supply-chain/payments/:id/swift', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const paymentId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';

    try {
        const payment = await dbGet('SELECT p.*, o.po_number, o.project_code FROM stock_order_payments p JOIN stock_orders o ON p.order_id = o.id WHERE p.id = ?', [paymentId]);
        if (!payment) {
            return res.status(404).json({ error: 'Parcela de pagamento não encontrada.' });
        }

        if (payment.swift_file_path) {
            const rel = payment.swift_file_path.replace(/^\//, '');
            const fullPath = path.isAbsolute(rel) ? rel : path.join(__dirname, rel);
            try {
                if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
            } catch (err) {
                console.warn('[DELETE SWIFT FILE]', err.message);
            }
        }

        await dbRun(`UPDATE stock_order_payments SET 
            status = 'PENDING', payment_date = NULL, exchange_rate_brl = NULL, amount_brl = NULL,
            swift_file_path = NULL
            WHERE id = ?`, [paymentId]);

        if (payment.project_code) {
            const otherPaid = await dbGet(`SELECT COUNT(*) as count FROM stock_order_payments p JOIN stock_orders o ON p.order_id = o.id WHERE o.project_code = ? AND p.id != ? AND p.status = 'PAID'`, [payment.project_code, paymentId]);
            if (!otherPaid || otherPaid.count === 0) {
                const p = await dbGet('SELECT checklist FROM projects WHERE code = ?', [payment.project_code]);
                if (p) {
                    let chk = {};
                    try { chk = JSON.parse(p.checklist || '{}'); } catch(e) {}
                    chk.swift_pagamento = false;
                    await dbRun('UPDATE projects SET checklist = ?, lastUpdate = ? WHERE code = ?', [JSON.stringify(chk), new Date().toISOString(), payment.project_code]);
                }
            }
        }

        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            new Date().toISOString(),
            '#f59e0b',
            `<strong>[SWIFT EXCLUÍDO]</strong> Comprovante SWIFT da parcela <strong>${payment.description}</strong> da PO <strong>${payment.po_number}</strong> foi excluído e o status retornou para PENDENTE por <strong>${user}</strong>.`
        ]);

        const updated = await dbGet('SELECT * FROM stock_order_payments WHERE id = ?', [paymentId]);
        res.json({ success: true, message: 'Comprovante SWIFT excluído com sucesso e parcela revertida para Pendente.', payment: updated });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao excluir comprovante SWIFT: ' + err.message });
    }
});

// POST /api/supply-chain/orders/:id/reconfigure-payments - Reconfigura livremente as parcelas de câmbio (percentuais, entrada, saldo e prazos)
app.post('/api/supply-chain/orders/:id/reconfigure-payments', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const orderId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';
    const { payment_terms_desc, installments } = req.body;

    try {
        const order = await resolveOrMaterializeStockOrder(orderId, user);
        if (!order) return res.status(404).json({ error: 'Ordem não encontrada.' });

        if (!Array.isArray(installments) || installments.length === 0) {
            return res.status(400).json({ error: 'Nenhuma parcela informada.' });
        }

        const totalFob = parseFloat(order.total_fob_value) || 0;
        const currency = order.currency || 'USD';
        const now = new Date().toISOString();

        // 1. Atualizar a descrição e o tipo da condição na ordem (para evitar recálculos automáticos indesejados, mantendo 25_25_30_20_BL rastreável)
        let termsType = 'CUSTOM';
        if (installments.length === 1 && installments[0].percentage >= 99) {
            const descLower = (installments[0].description || '').toLowerCase();
            if (descLower.includes('antecipado')) {
                termsType = '100_ADVANCE';
            } else {
                termsType = '120_DAYS_BL';
            }
        } else if (
            installments.length === 4 &&
            parseFloat(installments[0].percentage) === 25 &&
            parseFloat(installments[1].percentage) === 25 &&
            parseFloat(installments[2].percentage) === 30 &&
            parseFloat(installments[3].percentage) === 20
        ) {
            termsType = '25_25_30_20_BL';
        }
        await dbRun('UPDATE stock_orders SET payment_terms_desc = ?, payment_terms_type = ?, updated_at = ? WHERE id = ?', [
            payment_terms_desc ? payment_terms_desc.trim() : 'Personalizado',
            termsType,
            now,
            order.id
        ]);

        // Buscar pagamentos atuais para preservar comprovantes SWIFT já anexados se houver
        const currentPayments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [order.id]);

        // 2. Limpar pagamentos antigos da ordem
        await dbRun('DELETE FROM stock_order_payments WHERE order_id = ?', [order.id]);

        // 3. Inserir novas parcelas configuradas
        let instNum = 1;
        for (const inst of installments) {
            const pct = parseFloat(inst.percentage) || 0;
            const amt = parseFloat(inst.amount_currency) || Math.round(totalFob * (pct / 100) * 100) / 100;
            const desc = (inst.description || `Parcela ${instNum}`).trim();
            const dueDate = inst.due_date || now.split('T')[0];
            
            // Preservar dados de liquidação se essa parcela correspondente já estava paga
            const oldMatch = currentPayments[instNum - 1];
            const isOldPaid = oldMatch && (oldMatch.status === 'PAID' || !!oldMatch.swift_file_path);
            const status = inst.status || (isOldPaid ? oldMatch.status : 'PENDING');
            const swiftPath = inst.swift_file_path || (isOldPaid ? oldMatch.swift_file_path : null);
            const paymentDate = inst.payment_date || (isOldPaid ? oldMatch.payment_date : null);
            const exRate = inst.exchange_rate_brl || (isOldPaid ? oldMatch.exchange_rate_brl : null);
            const amtBrl = inst.amount_brl || (isOldPaid ? oldMatch.amount_brl : null);
            const payNotes = inst.notes !== undefined ? inst.notes : (isOldPaid ? oldMatch.notes : null);

            await dbRun(`INSERT INTO stock_order_payments (
                order_id, installment_number, description, percentage, amount_currency, currency, due_date, status, payment_date, swift_file_path, exchange_rate_brl, amount_brl, notes, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
                order.id, instNum, desc, pct, amt, currency, dueDate, status, paymentDate, swiftPath, exRate, amtBrl, payNotes, now
            ]);
            instNum++;
        }

        // Atualizar projeto vinculado se houver
        if (order.project_code) {
            await dbRun('UPDATE projects SET lastUpdate = ? WHERE code = ?', [now, order.project_code]);
        }

        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            now,
            '#38bdf8',
            `<strong>[CONDIÇÃO CAMBIAL ALTERADA]</strong> Parcelas de câmbio da PO <strong>${order.po_number}</strong> (${order.client_name || order.supplier_name}) reconfiguradas por <strong>${user}</strong>: ${payment_terms_desc || installments.map(i => `${i.percentage}% ${i.description}`).join(' + ')}.`
        ]);

        const updatedPayments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [order.id]);
        const updatedOrder = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [order.id]);
        updatedOrder.payments = updatedPayments;

        res.json({ success: true, order: updatedOrder, payments: updatedPayments });
    } catch (err) {
        console.error('[RECONFIGURE PAYMENTS ERROR]', err);
        res.status(500).json({ error: 'Erro ao reconfigurar parcelas: ' + err.message });
    }
});

// PATCH /api/supply-chain/orders/:id/fob - Atualização manual rápida do Valor Total FOB da Ordem
app.patch('/api/supply-chain/orders/:id/fob', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const { id } = req.params;
    const user = req.user ? req.user.username : 'Sistema';
    try {
        const order = await resolveOrMaterializeStockOrder(id, user);
        if (!order) return res.status(404).json({ error: 'Ordem não encontrada.' });

        const rawFob = req.body.total_fob_value;
        const newTotalFob = parseFloat(rawFob);
        if (isNaN(newTotalFob) || newTotalFob < 0) {
            return res.status(400).json({ error: 'Valor FOB inválido. Por favor, forneça um número válido maior ou igual a zero.' });
        }

        const recalculatePending = req.body.recalculate_pending === true || req.body.recalculate_pending === 'true';
        const now = new Date().toISOString();
        const oldFob = order.total_fob_value || 0;

        // 1. Atualizar ordem
        await dbRun('UPDATE stock_orders SET total_fob_value = ?, updated_at = ? WHERE id = ?', [newTotalFob, now, order.id]);

        // 2. Se a ordem tiver apenas 1 item em stock_order_items, sincronizar o item unitário/total para manter integridade
        //    Se tiver múltiplos itens e TODOS estiverem com unit_price_fob = 0, ratear proporcionalmente pelas quantidades
        const items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ?', [order.id]);
        if (items && items.length === 1) {
            const singleItem = items[0];
            const qty = singleItem.qty_ordered > 0 ? singleItem.qty_ordered : 1;
            const newUnitPrice = Math.round((newTotalFob / qty) * 100) / 100;
            await dbRun('UPDATE stock_order_items SET unit_price_fob = ?, total_price_fob = ? WHERE id = ?', [newUnitPrice, newTotalFob, singleItem.id]);
        } else if (items && items.length > 1 && items.every(it => !(parseFloat(it.unit_price_fob) > 0))) {
            const totalQty = items.reduce((s, it) => s + (it.qty_ordered > 0 ? it.qty_ordered : 1), 0);
            if (totalQty > 0) {
                for (const it of items) {
                    const q = it.qty_ordered > 0 ? it.qty_ordered : 1;
                    const uPrice = Math.round((newTotalFob / totalQty) * 100) / 100;
                    const tPrice = Math.round((uPrice * q) * 100) / 100;
                    await dbRun('UPDATE stock_order_items SET unit_price_fob = ?, total_price_fob = ? WHERE id = ?', [uPrice, tPrice, it.id]);
                }
            }
        }

        // 3. Se solicitado, recalcular apenas parcelas PENDENTES (nunca alterar parcelas PAGAS ou com SWIFT)
        if (recalculatePending) {
            const payments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [order.id]);
            if (payments && payments.length > 0) {
                // Calcular total já pago
                let paidTotal = 0;
                let pendingPctSum = 0;
                for (const p of payments) {
                    if (p.status === 'PAID' || p.swift_file_path) {
                        paidTotal += (parseFloat(p.amount_currency) || 0);
                    } else {
                        pendingPctSum += (parseFloat(p.percentage) || 0);
                    }
                }
                const remainingFob = Math.max(0, newTotalFob - paidTotal);

                for (const p of payments) {
                    if (p.status !== 'PAID' && !p.swift_file_path) {
                        let newAmt = 0;
                        if (pendingPctSum > 0) {
                            newAmt = Math.round((remainingFob * (parseFloat(p.percentage) / pendingPctSum)) * 100) / 100;
                        } else {
                            newAmt = Math.round((newTotalFob * (parseFloat(p.percentage || 100) / 100)) * 100) / 100;
                        }
                        await dbRun('UPDATE stock_order_payments SET amount_currency = ? WHERE id = ?', [newAmt, p.id]);
                    }
                }
            }
        }

        // 4. Se a ordem pertencer a um projeto e for a única ordem do projeto, atualizar import_total_fob_value do projeto
        if (order.project_code) {
            const prjCode = order.project_code;
            const otherOrders = await dbAll('SELECT id FROM stock_orders WHERE (project_code = ? OR project_code = ?) AND id != ?', [prjCode, prjCode.replace(/^PRJTEC0+/, 'PRJ'), order.id]);
            if (!otherOrders || otherOrders.length === 0) {
                await dbRun('UPDATE projects SET import_total_fob_value = ?, lastUpdate = ? WHERE code = ?', [newTotalFob, now, prjCode]);
            }
        }

        await recordAuditLog(
            order.project_code || `ORD-${order.id}`,
            user,
            `Valor FOB da ordem ${order.po_number} atualizado de ${order.currency || 'USD'} ${oldFob} para ${order.currency || 'USD'} ${newTotalFob}${recalculatePending ? ' (parcelas pendentes recalculadas)' : ''}.`
        );

        const updatedOrder = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [order.id]);
        updatedOrder.items = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ? ORDER BY id ASC', [order.id]);
        updatedOrder.payments = await dbAll('SELECT * FROM stock_order_payments WHERE order_id = ? ORDER BY installment_number ASC', [order.id]);

        res.json({
            success: true,
            message: `Valor Total FOB atualizado com sucesso para ${order.currency || 'USD'} ${newTotalFob.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}!`,
            order: updatedOrder
        });
    } catch (err) {
        console.error('[UPDATE FOB ERROR]', err);
        res.status(500).json({ error: 'Erro ao atualizar Valor FOB: ' + err.message });
    }
});

// GET /api/supply-chain/sku-matrix - Matriz de busca instantânea de máquinas em estoque/trânsito
app.get('/api/supply-chain/sku-matrix', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const q = (req.query.q || '').trim().toUpperCase();
    const includeDelivered = req.query.include_delivered === '1' || req.query.include_delivered === 'true';

    try {
        // Mapa consolidado de baixas / nacionalizações já registradas por item no EADI
        const clearanceRows = await dbAll(`
            SELECT ci.order_item_id, SUM(ci.qty_cleared) as total_cleared
            FROM stock_eadi_clearance_items ci
            JOIN stock_eadi_clearances c ON ci.clearance_id = c.id
            GROUP BY ci.order_item_id
        `);
        const clearedMap = {};
        clearanceRows.forEach(r => {
            clearedMap[r.order_item_id] = r.total_cleared || 0;
        });

        let sql = `
            SELECT 
                soi.id as item_id,
                soi.sku,
                soi.tecfag_sku,
                soi.description,
                soi.notes as item_notes,
                soi.qty_ordered,
                soi.qty_shipped,
                soi.qty_eadi_admitted,
                soi.unit_price_fob,
                soi.project_code as item_project_code,
                soi.client_name as item_client_name,
                so.id as order_id,
                so.po_number,
                so.supplier_id,
                so.supplier_name,
                so.invoice_number,
                so.stage,
                so.customs_regime,
                so.container_id,
                so.vessel_name,
                so.etd_date,
                so.eta_port_date,
                so.eta_warehouse_date,
                so.eadi_entry_date,
                so.actual_arrival_date,
                so.currency,
                so.transport_mode,
                so.project_code as order_project_code,
                so.client_name as order_client_name
            FROM stock_order_items soi
            JOIN stock_orders so ON soi.order_id = so.id
            WHERE so.stage != 'CANCELADO'
        `;
        const params = [];

        if (!includeDelivered) {
            sql += ` AND so.stage != 'DOCA_GALPAO'`;
        }

        if (q) {
            sql += ` AND (
                UPPER(soi.sku) LIKE ?
                OR UPPER(COALESCE(soi.tecfag_sku, '')) LIKE ?
                OR UPPER(COALESCE(soi.description, '')) LIKE ?
                OR UPPER(COALESCE(so.po_number, '')) LIKE ?
                OR UPPER(COALESCE(so.container_id, '')) LIKE ?
                OR UPPER(COALESCE(so.supplier_name, '')) LIKE ?
                OR UPPER(COALESCE(so.invoice_number, '')) LIKE ?
            )`;
            const wildcard = `%${q}%`;
            params.push(wildcard, wildcard, wildcard, wildcard, wildcard, wildcard, wildcard);
        }

        sql += ` ORDER BY soi.sku ASC, so.id ASC`;
        const rows = await dbAll(sql, params);

        const resolveIncomingEtaWh = (row) => {
            if (row.eta_warehouse_date) return { date: row.eta_warehouse_date, estimated: false };
            const isCourier = (row.transport_mode || '').toUpperCase() === 'COURIER';
            if (row.eta_port_date) {
                const d = new Date(row.eta_port_date + 'T00:00:00Z');
                if (!isNaN(d.getTime())) {
                    d.setUTCDate(d.getUTCDate() + (isCourier ? 2 : 15));
                    return { date: d.toISOString().split('T')[0], estimated: true };
                }
            }
            if (row.etd_date) {
                const d = new Date(row.etd_date + 'T00:00:00Z');
                if (!isNaN(d.getTime())) {
                    d.setUTCDate(d.getUTCDate() + (isCourier ? 5 : 50));
                    return { date: d.toISOString().split('T')[0], estimated: true };
                }
            }
            return { date: null, estimated: false };
        };

        // Agrupamento inteligente por SKU considerando saldo líquido real
        const matrixMap = {};
        for (const row of rows) {
            const skuKey = (row.sku || '').trim().toUpperCase();
            if (!skuKey) continue;

            const baseQty = row.qty_shipped > 0 ? row.qty_shipped : row.qty_ordered;
            let effectiveQty = baseQty;
            let qtyAdmitted = null;
            let qtyCleared = 0;

            if (row.stage === 'ENTREPOSTADO_EADI') {
                qtyAdmitted = row.qty_eadi_admitted > 0 ? row.qty_eadi_admitted : baseQty;
                qtyCleared = clearedMap[row.item_id] || 0;
                effectiveQty = Math.max(0, qtyAdmitted - qtyCleared);
            }

            // Ignora itens cujo saldo disponível já foi 100% nacionalizado/zerado
            if (effectiveQty <= 0) {
                continue;
            }

            if (!matrixMap[skuKey]) {
                matrixMap[skuKey] = {
                    sku: skuKey,
                    tecfag_sku: row.tecfag_sku ? String(row.tecfag_sku).trim().toUpperCase() : '',
                    description: row.description || skuKey,
                    total_pipeline_qty: 0,
                    qty_in_fabrication: 0,
                    qty_on_sea: 0,
                    qty_at_port: 0,
                    qty_in_eadi: 0,
                    qty_in_warehouse: 0,
                    earliest_eta_warehouse: null,
                    batches: []
                };
            } else if (!matrixMap[skuKey].tecfag_sku && row.tecfag_sku) {
                matrixMap[skuKey].tecfag_sku = String(row.tecfag_sku).trim().toUpperCase();
            }

            const isIncomingTransit = (
                row.stage === 'PO_EMITIDA' ||
                row.stage === 'EM_FABRICACAO' ||
                row.stage === 'PACKING_LIST_EMBARQUE' ||
                row.stage === 'NO_NAVIO' ||
                row.stage === 'NO_PORTO_DESEMBARACO'
            );

            if (row.stage === 'PO_EMITIDA' || row.stage === 'EM_FABRICACAO' || row.stage === 'PACKING_LIST_EMBARQUE') {
                matrixMap[skuKey].qty_in_fabrication += effectiveQty;
                matrixMap[skuKey].total_pipeline_qty += effectiveQty;
            } else if (row.stage === 'NO_NAVIO') {
                matrixMap[skuKey].qty_on_sea += effectiveQty;
                matrixMap[skuKey].total_pipeline_qty += effectiveQty;
            } else if (row.stage === 'NO_PORTO_DESEMBARACO') {
                matrixMap[skuKey].qty_at_port += effectiveQty;
                matrixMap[skuKey].total_pipeline_qty += effectiveQty;
            } else if (row.stage === 'ENTREPOSTADO_EADI') {
                matrixMap[skuKey].qty_in_eadi += effectiveQty;
                matrixMap[skuKey].total_pipeline_qty += effectiveQty;
            } else if (row.stage === 'DOCA_GALPAO') {
                matrixMap[skuKey].qty_in_warehouse += effectiveQty;
            }

            const resolvedEta = isIncomingTransit
                ? resolveIncomingEtaWh(row)
                : { date: row.eta_warehouse_date || null, estimated: false };

            // Próxima Doca considera apenas embarques ativos que ainda vão chegar (Fábrica, Navio, Porto)
            if (isIncomingTransit && resolvedEta.date) {
                if (!matrixMap[skuKey].earliest_eta_warehouse || resolvedEta.date < matrixMap[skuKey].earliest_eta_warehouse) {
                    matrixMap[skuKey].earliest_eta_warehouse = resolvedEta.date;
                }
            }

            const allocProjectCode = row.item_project_code || row.order_project_code || null;
            const allocClientName = row.item_client_name || row.order_client_name || null;

            matrixMap[skuKey].batches.push({
                item_id: row.item_id,
                order_id: row.order_id,
                po_number: row.po_number,
                supplier_id: row.supplier_id,
                supplier_name: row.supplier_name,
                invoice_number: row.invoice_number,
                stage: row.stage,
                qty: effectiveQty,
                qty_original: baseQty,
                qty_admitted: qtyAdmitted,
                qty_cleared: qtyCleared,
                item_description: row.description || '',
                item_notes: row.item_notes || '',
                project_code: allocProjectCode,
                client_name: allocClientName,
                unit_price_fob: row.unit_price_fob,
                currency: row.currency,
                container_id: row.container_id || 'A Definir',
                vessel_name: row.vessel_name || 'A Definir',
                eta_port_date: row.eta_port_date,
                eta_warehouse_date: resolvedEta.date,
                eta_is_estimated: resolvedEta.estimated,
                eadi_entry_date: row.eadi_entry_date,
                actual_arrival_date: row.actual_arrival_date
            });
        }

        // Ordenar lotes dentro de cada SKU por prioridade operacional:
        // 1º EADI Bauru (FIFO por data de entrada), 2º Cargas em trânsito (menor ETA Doca primeiro, sem data por último), 3º Entregues na Doca
        const stagePriority = {
            'ENTREPOSTADO_EADI': 1,
            'NO_PORTO_DESEMBARACO': 2,
            'NO_NAVIO': 3,
            'PACKING_LIST_EMBARQUE': 4,
            'EM_FABRICACAO': 5,
            'PO_EMITIDA': 6,
            'DOCA_GALPAO': 7
        };

        const segSkuMap = (app.locals && typeof app.locals.getSegregatedSkuMap === 'function')
            ? app.locals.getSegregatedSkuMap()
            : {};

        const skuList = Object.values(matrixMap);
        skuList.forEach(skuItem => {
            const segEntry = segSkuMap[String(skuItem.sku || '').toUpperCase().trim()] ||
                (skuItem.tecfag_sku ? segSkuMap[skuItem.tecfag_sku] : null);
            skuItem.segregated_qty = segEntry ? segEntry.qty : 0;
            skuItem.batches.sort((a, b) => {
                const isEadiA = a.stage === 'ENTREPOSTADO_EADI';
                const isEadiB = b.stage === 'ENTREPOSTADO_EADI';
                if (isEadiA && !isEadiB) return -1;
                if (!isEadiA && isEadiB) return 1;
                if (isEadiA && isEadiB) {
                    const ea = a.eadi_entry_date || '9999-12-31';
                    const eb = b.eadi_entry_date || '9999-12-31';
                    return ea.localeCompare(eb);
                }

                const isDocaA = a.stage === 'DOCA_GALPAO';
                const isDocaB = b.stage === 'DOCA_GALPAO';
                if (isDocaA !== isDocaB) return isDocaA ? 1 : -1;
                if (isDocaA && isDocaB) {
                    const da = a.actual_arrival_date || '';
                    const db = b.actual_arrival_date || '';
                    return db.localeCompare(da);
                }

                const etaA = a.eta_warehouse_date || '9999-12-31';
                const etaB = b.eta_warehouse_date || '9999-12-31';
                if (etaA !== etaB) return etaA.localeCompare(etaB);

                return (stagePriority[a.stage] || 99) - (stagePriority[b.stage] || 99);
            });
        });

        res.json({
            count: skuList.length,
            matrix: skuList
        });
    } catch (err) {
        res.status(500).json({ error: 'Erro ao buscar matriz de SKUs em estoque: ' + err.message });
    }
});

// POST /api/supply-chain/extract-invoice - Extração de Proforma Invoice por IA / OCR
app.post('/api/supply-chain/extract-invoice', authenticateToken, restrictToSupplyChain, supplyChainUpload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Nenhum arquivo de fatura/proforma enviado.' });
    }

    try {
        const filePath = req.file.path;
        const fileMime = req.file.mimetype;
        const aiResult = await extractInvoiceDataFromFile(filePath, req.file.originalname, fileMime);

        if (aiResult) {
            aiResult.file_path = 'uploads/' + req.file.filename;
            aiResult.original_name = req.file.originalname;
        }

        res.json({
            success: true,
            extracted: aiResult
        });
    } catch (err) {
        console.error('[INVOICE OCR ERROR]', err);
        res.status(500).json({ error: 'Erro ao processar arquivo da fatura: ' + err.message });
    }
});

// POST /api/supply-chain/extract-packing-list - Extração de Packing List Oficial (Pesos GW/NW, Cubagem CBM e Caixas)
app.post('/api/supply-chain/extract-packing-list', authenticateToken, restrictToSupplyChain, supplyChainUpload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Nenhum arquivo de Packing List enviado.' });
    }

    const filePath = req.file.path;
    const fileMime = req.file.mimetype;
    let extractedText = '';

    try {
        if (fileMime.includes('pdf') || req.file.originalname.toLowerCase().endsWith('.pdf')) {
            try {
                const dataBuffer = fs.readFileSync(filePath);
                const pdfData = await pdfParse(dataBuffer);
                extractedText = pdfData.text || '';
            } catch (pdfErr) {
                console.warn('[PACKING LIST OCR] Aviso ao extrair texto:', pdfErr.message);
            }
        }

        let inlinePart = null;
        try {
            const fileBuffer = fs.readFileSync(filePath);
            let mime = fileMime;
            const lowerName = req.file.originalname.toLowerCase();
            if (lowerName.endsWith('.pdf') || (fileMime && fileMime.includes('pdf'))) {
                mime = 'application/pdf';
            } else if (lowerName.endsWith('.png')) {
                mime = 'image/png';
            } else if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
                mime = 'image/jpeg';
            } else if (lowerName.endsWith('.webp')) {
                mime = 'image/webp';
            }
            if (mime === 'application/pdf' || mime.startsWith('image/')) {
                inlinePart = {
                    inlineData: {
                        mimeType: mime,
                        data: fileBuffer.toString('base64')
                    }
                };
            }
        } catch (bufErr) {
            console.warn('[PACKING LIST OCR] Falha ao codificar buffer:', bufErr.message);
        }

        let aiResult = null;
        const apiKey = process.env.GEMINI_API_KEY;

        if (apiKey && apiKey.trim() !== '') {
            try {
                const prompt = `
Você é o Especialista em Logística Internacional e Comércio Exterior da Tecfag.
Sua missão é extrair com extrema precisão os dados logísticos do PACKING LIST (Romaneio de Carga) em anexo.

ATENÇÃO CRÍTICA:
Um Packing List descreve EMBALAGENS, MEDIDAS, CUBAGEM (CBM), PESOS (GROSS WEIGHT - GW e NET WEIGHT - NW) e QUANTIDADES de máquinas.
O Packing List NÃO POSSUI PREÇOS MONETÁRIOS. NUNCA invente preços.

Texto Bruto Extraído (Referência Auxiliar):
"""
${extractedText.substring(0, 40000)}
"""

REGRAS DE EXTRAÇÃO:
1. CUBAGEM TOTAL (CBM / Volume em m³): Procure pelo total de CBM / m³ (ex: 8.5, 12.3, 24.0, etc.).
2. PESO BRUTO TOTAL (GW em kg): Procure por Total Gross Weight (G.W.) em kg.
3. PESO LÍQUIDO TOTAL (NW em kg): Procure por Total Net Weight (N.W.) em kg.
4. TOTAL DE PACOTES / CAIXAS: Número total de caixas de madeira (Wooden Cases) ou volumes (ex: 4 cases).
5. TIPO DE EMBALAGEM: "Wooden Cases" (Caixas de Madeira), "Pallets", "Cartons", etc.
6. ITENS: Liste os modelos e quantidades contidos nos volumes (sem preços).

Estrutura JSON obrigatória:
{
  "packing_list_number": "Número do Packing List se constar",
  "packing_list_date": "YYYY-MM-DD",
  "total_cbm": 0.0,
  "gross_weight_kg": 0.0,
  "net_weight_kg": 0.0,
  "packages_count": 1,
  "packages_type": "Wooden Cases",
  "items": [
    {
      "item_no": 1,
      "sku": "MODELO",
      "description": "Descrição",
      "qty_ordered": 1,
      "package_no": 1,
      "cbm": 0.0,
      "gw_kg": 0.0
    }
  ]
}

Responda APENAS o JSON puro. Não utilize blocos markdown (\`\`\`json).
`;
                const contentsParts = [];
                if (inlinePart) contentsParts.push(inlinePart);
                contentsParts.push({ text: prompt });

                const candidateModels = [
                    process.env.GEMINI_MODEL || 'gemini-1.5-flash',
                    'gemini-flash-latest',
                    'gemini-2.0-flash'
                ];

                for (const modelName of candidateModels) {
                    try {
                        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
                        const payload = {
                            contents: [{ parts: contentsParts }],
                            generationConfig: { responseMimeType: "application/json" }
                        };
                        const aiRes = await fetch(geminiUrl, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(payload)
                        });
                        if (aiRes.ok) {
                            const aiData = await aiRes.json();
                            if (aiData.candidates && aiData.candidates[0] && aiData.candidates[0].content && aiData.candidates[0].content.parts[0]) {
                                const rawText = aiData.candidates[0].content.parts[0].text;
                                aiResult = cleanAndParseJSON(rawText);
                                if (aiResult) break;
                            }
                        }
                    } catch (mErr) {
                        console.warn(`[PACKING LIST OCR] Erro ao tentar modelo ${modelName}:`, mErr.message);
                    }
                }
            } catch (gErr) {
                console.warn('[PACKING LIST OCR] Falha ao processar com Gemini:', gErr.message);
            }
        }

        if (!aiResult) {
            aiResult = {
                total_cbm: 0.0,
                gross_weight_kg: 0.0,
                net_weight_kg: 0.0,
                packages_count: 1,
                packages_type: 'Wooden Cases',
                items: []
            };
        }

        aiResult.file_path = 'uploads/' + req.file.filename;
        aiResult.original_name = req.file.originalname;

        res.json({
            success: true,
            extracted: aiResult
        });
    } catch (err) {
        console.error('[PACKING LIST OCR ERROR]', err);
        res.status(500).json({ error: 'Erro ao processar Packing List: ' + err.message });
    }
});

// Função auxiliar de extração heurística via regex de faturas
function parseInvoiceTextHeuristically(text, suppliers) {
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    let supplierName = '';
    let invoiceNumber = '';
    let invoiceDate = new Date().toISOString().split('T')[0];
    let currency = 'USD';
    let totalFob = 0;
    const items = [];

    // Identificar fornecedor
    for (const s of suppliers) {
        if (text.toLowerCase().includes(s.name.toLowerCase()) || text.toLowerCase().includes(s.name.split(' ')[0].toLowerCase())) {
            supplierName = s.name;
            currency = s.currency || 'USD';
            break;
        }
    }

    // Identificar Número da Fatura
    const invMatch = text.match(/(?:INVOICE\s*(?:NO|NUMBER|#)?|PROFORMA\s*INVOICE\s*NO?|P\/I\s*NO?|PI\s*NO?)\s*[:.]?\s*([A-Za-z0-9\-_/]+)/i);
    if (invMatch && invMatch[1]) {
        invoiceNumber = invMatch[1].trim();
    }

    // Identificar Data
    const dateMatch = text.match(/(?:DATE|DATED)\s*[:.]?\s*([0-9]{1,4}[\/\-\.][0-9]{1,2}[\/\-\.][0-9]{1,4})/i);
    if (dateMatch && dateMatch[1]) {
        const parts = dateMatch[1].split(/[\/\-\.]/);
        if (parts.length === 3) {
            if (parts[0].length === 4) {
                invoiceDate = `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
            } else if (parts[2].length === 4) {
                invoiceDate = `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
            }
        }
    }

    // Identificar Itens e Modelos
    let lineIdx = 1;
    for (const line of lines) {
        // Suportar linhas com ou sem número sequencial na frente (ex: "1. FR-770 ...", "1 FR-770 ...", "FR-770 ...")
        const itemMatch = line.match(/^(?:(?:item\s*)?(\d{1,3})[\.\)\-]?\s+)?([A-Za-z0-9\-_/]{2,25})\s+(.+?)\s+(\d+)\s*(?:PCS|SETS|UN|UNITS|PCS\.)?\s+[\$€¥]?\s*([\d,.]+)\s+[\$€¥]?\s*([\d,.]+)/i);
        if (itemMatch) {
            const itemSeq = itemMatch[1] ? parseInt(itemMatch[1]) : lineIdx++;
            const sku = itemMatch[2].trim().toUpperCase();
            const desc = itemMatch[3].trim();
            const qty = parseInt(itemMatch[4]) || 1;
            const unitPrice = parseInvoiceNumber(itemMatch[5]);
            const itemTotal = parseInvoiceNumber(itemMatch[6]) || (qty * unitPrice);

            items.push({
                item_no: itemSeq,
                sku: sku,
                description: desc,
                qty_ordered: qty,
                unit_price_fob: unitPrice,
                total_price_fob: itemTotal
            });
            totalFob += itemTotal;
        }
    }

    // Identificar Total FOB:
    // 1. Se calculou pela soma dos itens identificados
    if (totalFob === 0 && items.length > 0) {
        totalFob = items.reduce((sum, it) => sum + (it.total_price_fob || 0), 0);
    }

    // 2. Se não calculou, buscar regex ampliado de TOTAL / GRAND TOTAL / AMOUNT / SAY TOTAL
    if (totalFob === 0) {
        const totalMatch = text.match(/(?:TOTAL(?:\s+AMOUNT|\s+FOB|\s+VALUE|\s+SUM|\s+PRICE)?|GRAND\s*TOTAL|NET\s*TOTAL|FOB\s*TOTAL|SAY\s*TOTAL)\s*[:.\-]?\s*(?:USD|US\$|RMB|EUR|BRL|\$|€|¥)?\s*([0-9.,]+)/i);
        if (totalMatch && totalMatch[1]) {
            totalFob = parseInvoiceNumber(totalMatch[1]);
        }
    }

    // 3. Se ainda for 0, buscar nas linhas finais (rodapé da tabela) se há menção a US$ ou USD seguido de valor
    if (totalFob === 0) {
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i];
            const footerMatch = line.match(/(?:USD|US\$|\$)\s*([0-9]{1,3}(?:[.,][0-9]{3})*(?:[.,][0-9]{2})?)/i);
            if (footerMatch && footerMatch[1]) {
                const parsedFooter = parseInvoiceNumber(footerMatch[1]);
                if (parsedFooter > 0) {
                    totalFob = parsedFooter;
                    break;
                }
            }
        }
    }

    return {
        supplier_name: supplierName || 'Fornecedor Internacional',
        invoice_number: invoiceNumber || `INV-${Date.now().toString().slice(-6)}`,
        invoice_date: invoiceDate,
        currency: currency,
        total_fob_value: Math.round(totalFob * 100) / 100,
        payment_terms_desc: '',
        items: items
    };
}

// POST /api/supply-chain/extract-di - Extração de Extrato de D.I. / DUIMP por IA para Baixa de EADI
app.post('/api/supply-chain/extract-di', authenticateToken, restrictToSupplyChain, supplyChainUpload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Nenhum arquivo de D.I. / DUIMP enviado.' });
    }

    const filePath = req.file.path;
    const fileMime = req.file.mimetype;
    const orderIdParam = req.body.order_id ? parseInt(req.body.order_id) : null;
    let extractedText = '';

    try {
        // 1. Extração de texto de PDF (para referência de OCR)
        if (fileMime.includes('pdf') || req.file.originalname.toLowerCase().endsWith('.pdf')) {
            try {
                const dataBuffer = fs.readFileSync(filePath);
                const pdfData = await pdfParse(dataBuffer);
                extractedText = pdfData.text || '';
            } catch (pdfErr) {
                console.warn('[DI OCR] Aviso ao extrair texto bruto com pdf-parse:', pdfErr.message);
            }
        }

        // 2. Preparar anexo multimodal nativo para o Gemini (PDF ou Imagem)
        let inlinePart = null;
        try {
            const fileBuffer = fs.readFileSync(filePath);
            let mime = fileMime;
            const lowerName = req.file.originalname.toLowerCase();
            if (lowerName.endsWith('.pdf') || (fileMime && fileMime.includes('pdf'))) {
                mime = 'application/pdf';
            } else if (lowerName.endsWith('.png')) {
                mime = 'image/png';
            } else if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
                mime = 'image/jpeg';
            } else if (lowerName.endsWith('.webp')) {
                mime = 'image/webp';
            }

            if (mime === 'application/pdf' || mime.startsWith('image/')) {
                inlinePart = {
                    inlineData: {
                        mimeType: mime,
                        data: fileBuffer.toString('base64')
                    }
                };
            }
        } catch (bufErr) {
            console.warn('[DI OCR] Falha ao codificar buffer para inlineData:', bufErr.message);
        }

        // 3. Buscar contexto da ordem selecionada ou ordens candidatas no EADI
        let targetOrder = null;
        let targetOrderItems = [];
        if (orderIdParam) {
            targetOrder = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderIdParam]);
            if (targetOrder) {
                targetOrderItems = await dbAll(`
                    SELECT oi.*, 
                           COALESCE(SUM(ci.qty_cleared), 0) as total_cleared
                    FROM stock_order_items oi
                    LEFT JOIN stock_eadi_clearance_items ci ON ci.order_item_id = oi.id
                    WHERE oi.order_id = ?
                    GROUP BY oi.id
                    ORDER BY oi.id ASC
                `, [targetOrder.id]);
            }
        }

        const candidateOrders = await dbAll(`
            SELECT o.id, o.po_number, o.supplier_name, o.invoice_number, o.container_id, o.stage
            FROM stock_orders o
            WHERE o.stage = 'ENTREPOSTADO_EADI' OR o.customs_regime = 'ENTREPOSTO_EADI'
            ORDER BY o.id DESC
        `);

        let orderContextPrompt = '';
        if (targetOrder) {
            orderContextPrompt = `
=======================================================
CONTAINER / ORDEM SELECIONADA NO SISTEMA (ORDEM ID: ${targetOrder.id}):
- PO: "${targetOrder.po_number}"
- Fornecedor: "${targetOrder.supplier_name}"
- Invoice Declarada: "${targetOrder.invoice_number || ''}"
- Container: "${targetOrder.container_id || ''}"

MÁQUINAS CADASTRADAS NESTA ORDEM (CRUZE COM AS ADIÇÕES DA D.I.):
${targetOrderItems.map(it => {
    const admitted = it.qty_eadi_admitted > 0 ? it.qty_eadi_admitted : (it.qty_shipped > 0 ? it.qty_shipped : it.qty_ordered);
    const balance = Math.max(0, admitted - it.total_cleared);
    return `* ITEM ID: ${it.id} | SKU/MODELO: "${it.sku}" | DESCRIÇÃO: "${it.description || ''}" | SALDO NO EADI: ${balance} un. | PREÇO FOB: $${it.unit_price_fob || 0}`;
}).join('\n')}
=======================================================
`;
        } else if (candidateOrders.length > 0) {
            orderContextPrompt = `
=======================================================
CONTAINERS / ORDENS ATIVAS NO ARMAZÉM EADI (SE NÃO HOUVER ORDEM SELECIONADA, IDENTIFIQUE A QUAL PERTENCE ESTA D.I.):
${candidateOrders.map(o => `* ID: ${o.id} | PO: "${o.po_number}" | Invoice: "${o.invoice_number || ''}" | Container: "${o.container_id || ''}" | Fornecedor: "${o.supplier_name}"`).join('\n')}
=======================================================
`;
        }

        let aiResult = null;
        const apiKey = process.env.GEMINI_API_KEY;

        if (apiKey && apiKey.trim() !== '') {
            try {
                const prompt = `
Você é o Auditor Sênior de Despacho Aduaneiro e Siscomex da Tecfag.
Sua missão é extrair com precisão cirúrgica de 100% todos os dados do Extrato da Declaração de Importação (D.I.) ou Declaração Única de Importação (DUIMP) anexada.

${orderContextPrompt}

Texto Bruto Extraído (Referência Auxiliar):
"""
${extractedText.substring(0, 45000)}
"""

=======================================================
INSTRUÇÕES DE EXTRAÇÃO DA D.I. / DUIMP:
=======================================================

1. CABEÇALHO ADUANEIRO:
   - "di_number": Número oficial da Declaração de Importação (formato tradicional "AA/NNNNNNN-D", ex: "26/1849201-0") ou número da DUIMP ("XXBRXXXXXXXXX-X").
   - "di_date": Data do registro ou desembaraço aduaneiro no formato "YYYY-MM-DD" (se estiver em DD/MM/AAAA, converta para YYYY-MM-DD).
   - "exchange_rate": Taxa cambial / Dólar PTAX aplicado no cálculo dos tributos da D.I. (número com até 4 casas decimais, ex: 5.4520).
   - "invoice_number_ref": Número da fatura comercial (Commercial Invoice) mencionada nas Informações Complementares, no campo 'Fatura Comercial' ou nas Adições.
   - "container_id_ref": Número do contêiner informado no extrato (ex: TGHU1234567).
   - "suggested_order_id": Se você conseguir identificar com certeza a qual ordem dos "CONTAINERS / ORDENS ATIVAS" esta D.I. pertence, preencha o ID correspondente; senão null.

2. TRIBUTOS RECOLHIDOS (VALORES EM REAIS R$):
   - "total_tax_paid": Valor TOTAL dos tributos debitados/recolhidos na D.I. (soma de II + IPI + PIS + COFINS + Taxa Siscomex).
   - "tax_ii": Valor total recolhido de Imposto de Importação (II) em reais.
   - "tax_ipi": Valor total recolhido de IPI em reais.
   - "tax_pis_cofins": Valor total recolhido de PIS + COFINS em reais.
   - "tax_icms": Valor de ICMS recolhido (se constar no documento, caso contrário 0.0).

3. ADIÇÕES E MÁQUINAS NACIONALIZADAS ("items"):
   - Analise cada Adição (Adição 001, Adição 002, etc.) da D.I.
   - Para cada adição / máquina desembaraçada:
     * "addition_no": Número da adição (ex: "001", "002").
     * "sku": O modelo industrial da máquina (ex: "FR-770", "BSF-5640", "ARLB160A", "ATB1000", "BZH-120", "FL2000A", "BF650", "EW220", "MT-50", etc.). Encontre o modelo citado na descrição detalhada da mercadoria.
     * "description": Descrição da máquina como consta na adição.
     * "qty_cleared": Quantidade de máquinas desembaraçadas nesta adição (número inteiro de unidades físicas).
     * "unit_price_fob": Preço unitário FOB em USD (se disponível) ou 0.0.
     * "matched_order_item_id": Se fornecemos a lista "MÁQUINAS CADASTRADAS NESTA ORDEM", aponte o "ITEM ID" que corresponde exatamente a esta máquina. Se não houver correspondência ou não houver ordem pré-selecionada, preencha null.

Estrutura JSON obrigatória:
{
  "di_number": "26/1849201-0",
  "di_date": "YYYY-MM-DD",
  "exchange_rate": 5.4500,
  "total_tax_paid": 0.0,
  "tax_ii": 0.0,
  "tax_ipi": 0.0,
  "tax_pis_cofins": 0.0,
  "tax_icms": 0.0,
  "invoice_number_ref": "",
  "container_id_ref": "",
  "suggested_order_id": null,
  "items": [
    {
      "addition_no": "001",
      "sku": "MODELO",
      "description": "Descrição",
      "qty_cleared": 1,
      "unit_price_fob": 0.0,
      "matched_order_item_id": null
    }
  ]
}

Responda APENAS o JSON puro. Não utilize blocos markdown (\`\`\`json).
`;

                const contentsParts = [];
                if (inlinePart) contentsParts.push(inlinePart);
                contentsParts.push({ text: prompt });

                const candidateModels = [
                    process.env.GEMINI_MODEL || 'gemini-1.5-flash',
                    'gemini-flash-latest',
                    'gemini-2.0-flash'
                ];

                for (const modelName of candidateModels) {
                    try {
                        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
                        const payload = {
                            contents: [{ parts: contentsParts }],
                            generationConfig: { responseMimeType: "application/json" }
                        };

                        const aiRes = await fetch(geminiUrl, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(payload)
                        });

                        if (aiRes.ok) {
                            const aiData = await aiRes.json();
                            if (aiData.candidates && aiData.candidates[0] && aiData.candidates[0].content && aiData.candidates[0].content.parts[0]) {
                                const rawText = aiData.candidates[0].content.parts[0].text;
                                let parsed = null;
                                try {
                                    const firstBrace = rawText.indexOf('{');
                                    const lastBrace = rawText.lastIndexOf('}');
                                    if (firstBrace !== -1 && lastBrace !== -1) {
                                        parsed = JSON.parse(rawText.substring(firstBrace, lastBrace + 1));
                                    } else {
                                        parsed = cleanAndParseJSON(rawText);
                                    }
                                } catch (e) {
                                    parsed = null;
                                }

                                if (parsed && parsed.di_number) {
                                    aiResult = parsed;
                                    break;
                                }
                            }
                        } else {
                            const errBody = await aiRes.text();
                            console.warn(`[DI OCR] Modelo ${modelName} retornou status ${aiRes.status}:`, errBody.substring(0, 150));
                        }
                    } catch (mErr) {
                        console.warn(`[DI OCR] Erro ao tentar modelo ${modelName}:`, mErr.message);
                    }
                }
            } catch (geminiErr) {
                console.warn('[DI OCR] Falha ao processar DI com Gemini:', geminiErr.message);
            }
        }

        // 4. Parser Heurístico / Regex se a IA falhou ou não retornou dados mínimos
        if (!aiResult || !aiResult.di_number) {
            aiResult = parseDiTextHeuristically(extractedText, targetOrderItems);
        }

        // 5. Cruzamento inteligente de itens se matched_order_item_id ainda não estiver preenchido
        let effectiveOrderId = targetOrder ? targetOrder.id : (aiResult.suggested_order_id || null);
        if (!effectiveOrderId && (aiResult.invoice_number_ref || aiResult.container_id_ref)) {
            const matchedOrder = await dbGet(`
                SELECT id FROM stock_orders 
                WHERE (stage = 'ENTREPOSTADO_EADI' OR customs_regime = 'ENTREPOSTO_EADI')
                  AND (
                    (invoice_number IS NOT NULL AND invoice_number != '' AND LOWER(invoice_number) LIKE LOWER(?))
                    OR (container_id IS NOT NULL AND container_id != '' AND LOWER(container_id) LIKE LOWER(?))
                    OR (po_number IS NOT NULL AND po_number != '' AND LOWER(po_number) LIKE LOWER(?))
                  )
                LIMIT 1
            `, [
                `%${(aiResult.invoice_number_ref || '___').trim()}%`,
                `%${(aiResult.container_id_ref || '___').trim()}%`,
                `%${(aiResult.invoice_number_ref || '___').trim()}%`
            ]);
            if (matchedOrder) {
                effectiveOrderId = matchedOrder.id;
                aiResult.suggested_order_id = matchedOrder.id;
            }
        }

        if (effectiveOrderId && (!targetOrderItems || targetOrderItems.length === 0)) {
            targetOrderItems = await dbAll(`
                SELECT oi.*, 
                       COALESCE(SUM(ci.qty_cleared), 0) as total_cleared
                FROM stock_order_items oi
                LEFT JOIN stock_eadi_clearance_items ci ON ci.order_item_id = oi.id
                WHERE oi.order_id = ?
                GROUP BY oi.id
                ORDER BY oi.id ASC
            `, [effectiveOrderId]);
        }

        if (targetOrderItems && targetOrderItems.length > 0 && aiResult && Array.isArray(aiResult.items)) {
            aiResult.items.forEach(it => {
                if (!it.matched_order_item_id && it.sku) {
                    const cleanSku = it.sku.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
                    const match = targetOrderItems.find(toi => {
                        const toiClean = toi.sku.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
                        return toiClean === cleanSku || toiClean.includes(cleanSku) || cleanSku.includes(toiClean);
                    });
                    if (match) {
                        it.matched_order_item_id = match.id;
                        it.sku = match.sku;
                        if (!it.unit_price_fob || it.unit_price_fob === 0) {
                            it.unit_price_fob = match.unit_price_fob || 0.0;
                        }
                    }
                }
            });
        }

        let alreadyRegistered = false;
        let existingClearance = null;
        if (aiResult.di_number) {
            const cleanDi = String(aiResult.di_number).replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
            if (cleanDi) {
                const found = await dbGet(`
                    SELECT c.*, o.po_number, o.container_id 
                    FROM stock_eadi_clearances c
                    LEFT JOIN stock_orders o ON c.order_id = o.id
                    WHERE LOWER(REPLACE(REPLACE(REPLACE(REPLACE(c.di_number, '/', ''), '-', ''), '.', ''), ' ', '')) = ?
                    LIMIT 1
                `, [cleanDi]);
                if (found) {
                    alreadyRegistered = true;
                    existingClearance = {
                        di_number: found.di_number,
                        di_date: found.di_date,
                        po_number: found.po_number || found.container_id || `ID #${found.order_id}`,
                        created_at: found.created_at
                    };
                }
            }
        }

        aiResult.file_path = 'uploads/' + req.file.filename;
        aiResult.original_name = req.file.originalname;

        res.json({
            success: true,
            extracted: aiResult,
            suggested_order_id: effectiveOrderId,
            already_registered: alreadyRegistered,
            existing_clearance: existingClearance
        });

    } catch (err) {
        console.error('[DI OCR ERROR]', err);
        res.status(500).json({ error: 'Erro ao processar arquivo da Declaração de Importação: ' + err.message });
    }
});

// Função auxiliar de extração heurística via regex de Declaração de Importação (D.I.)
function parseDiTextHeuristically(text, orderItems = []) {
    let diNumber = '';
    let diDate = new Date().toISOString().split('T')[0];
    let exchangeRate = 5.45;
    let totalTax = 0;
    let taxIi = 0;
    let taxIpi = 0;
    let taxPisCofins = 0;
    let taxIcms = 0;
    let invoiceRef = '';
    let containerRef = '';
    const items = [];

    // 1. Número da D.I. (formato XX/XXXXXXX-X)
    const diMatch = text.match(/\b(\d{2}\/\d{7}-\d)\b/);
    if (diMatch) {
        diNumber = diMatch[1];
    } else {
        const duimpMatch = text.match(/\b(\d{2}BR\d{9,11}-\d)\b/i);
        if (duimpMatch) diNumber = duimpMatch[1];
    }

    // 2. Data da D.I.
    const dateMatch = text.match(/(?:registro|desembara[çc]o|emiss[aã]o|data)[:\s]+(\d{2}[\/\.-]\d{2}[\/\.-]\d{4})/i);
    if (dateMatch) {
        const parts = dateMatch[1].split(/[\/\.-]/);
        if (parts.length === 3) {
            diDate = `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
        }
    }

    // 3. Taxa Cambial PTAX
    const rateMatch = text.match(/(?:taxa\s+(?:cambial|de\s+c[aâ]mbio)|c[aâ]mbio|ptax|moeda\/real)[:\s]+(?:R\$\s*)?([\d.,]+)/i);
    if (rateMatch) {
        const val = parseFloat(rateMatch[1].replace(/\./g, '').replace(',', '.'));
        if (!isNaN(val) && val > 0 && val < 50) {
            exchangeRate = val;
        }
    }

    // 4. Tributos
    const totTaxMatch = text.match(/(?:total\s+(?:dos\s+)?tributos(?:\s+recolhidos)?|total\s+recolhido|d[eé]bito\s+em\s+conta|valor\s+total\s+(?:recolhido|pago))[:\s]+(?:R\$\s*)?([\d.,]+)/i);
    if (totTaxMatch) {
        totalTax = parseFloat(totTaxMatch[1].replace(/\./g, '').replace(',', '.')) || 0;
    }

    const iiMatch = text.match(/(?:imposto\s+de\s+importa[çc][aã]o(?:\s*\(II\))?|(?<![a-zA-Z])I\.?I\.?)[:\s]+(?:R\$\s*)?([\d.,]+)/i);
    if (iiMatch) taxIi = parseFloat(iiMatch[1].replace(/\./g, '').replace(',', '.')) || 0;

    const ipiMatch = text.match(/(?:(?<![a-zA-Z])I\.?P\.?I\.?)[:\s]+(?:R\$\s*)?([\d.,]+)/i);
    if (ipiMatch) taxIpi = parseFloat(ipiMatch[1].replace(/\./g, '').replace(',', '.')) || 0;

    const pisMatch = text.match(/(?:PIS(?:\s*\/\s*COFINS|\/PASEP)?|COFINS)[:\s]+(?:R\$\s*)?([\d.,]+)/i);
    if (pisMatch) taxPisCofins = parseFloat(pisMatch[1].replace(/\./g, '').replace(',', '.')) || 0;

    // 5. Referência de Invoice e Container
    const invMatch = text.match(/(?:INVOICE|FATURA\s*COMERCIAL|FATURA)[:\s#]+([A-Za-z0-9\-_/]+)/i);
    if (invMatch) invoiceRef = invMatch[1].trim();

    const cntMatch = text.match(/\b([A-Z]{4}\s*\d{7})\b/i);
    if (cntMatch) containerRef = cntMatch[1].replace(/\s+/g, '');

    // 6. Tentar encontrar SKUs dos itens da ordem no texto
    if (orderItems && orderItems.length > 0) {
        orderItems.forEach((oi, idx) => {
            const skuRegex = new RegExp(`\\b${oi.sku.replace(/[^a-zA-Z0-9]/g, '')}\\b`, 'i');
            const cleanText = text.replace(/[^a-zA-Z0-9]/g, ' ');
            if (skuRegex.test(cleanText) || text.toLowerCase().includes(oi.sku.toLowerCase())) {
                const admitted = oi.qty_eadi_admitted > 0 ? oi.qty_eadi_admitted : (oi.qty_shipped > 0 ? oi.qty_shipped : oi.qty_ordered);
                const balance = Math.max(0, admitted - (oi.total_cleared || 0));
                items.push({
                    addition_no: String(idx + 1).padStart(3, '0'),
                    sku: oi.sku,
                    description: oi.description,
                    qty_cleared: Math.min(1, balance),
                    unit_price_fob: oi.unit_price_fob || 0.0,
                    matched_order_item_id: oi.id
                });
            }
        });
    }

    return {
        di_number: diNumber,
        di_date: diDate,
        exchange_rate: exchangeRate,
        total_tax_paid: totalTax,
        tax_ii: taxIi,
        tax_ipi: taxIpi,
        tax_pis_cofins: taxPisCofins,
        tax_icms: taxIcms,
        invoice_number_ref: invoiceRef,
        container_id_ref: containerRef,
        suggested_order_id: null,
        items: items
    };
}

// Helper seguro para converter strings monetárias (brasileiras ou americanas) em float
function parseDecimalSafely(val) {
    if (typeof val === 'number') return val;
    if (!val) return 0.0;
    const str = String(val).trim();
    if (str.includes(',') && str.includes('.')) {
        if (str.indexOf('.') < str.indexOf(',')) {
            return parseFloat(str.replace(/\./g, '').replace(',', '.')) || 0.0;
        } else {
            return parseFloat(str.replace(/,/g, '')) || 0.0;
        }
    } else if (str.includes(',')) {
        return parseFloat(str.replace(',', '.')) || 0.0;
    }
    const n = parseFloat(str);
    return isNaN(n) ? 0.0 : n;
}

// Fallback robusto via Regex para extração de DANFE (PDF ou texto)
function fallbackExtractDanfeFromText(extractedText, partialData = {}) {
    const text = extractedText || '';
    
    // Nº da NF
    let nfeNumber = partialData && partialData.nfe_number ? String(partialData.nfe_number).trim() : '';
    if (!nfeNumber) {
        const m = text.match(/(?:Nº|N[ºo°]|Número|NF-e\s*N[ºo°]?)\s*[:.]?\s*0*([1-9]\d{0,8})/i)
               || text.match(/DANFE[\s\S]{0,100}?N[ºo°]\s*0*([1-9]\d{0,8})/i);
        if (m) nfeNumber = m[1];
    }

    // Chave de acesso (44 dígitos numéricos)
    let nfeAccessKey = partialData && partialData.nfe_access_key ? String(partialData.nfe_access_key).replace(/\s+/g, '') : '';
    if (!nfeAccessKey) {
        const mKey = text.match(/\b(\d{4}\s*\d{4}\s*\d{4}\s*\d{4}\s*\d{4}\s*\d{4}\s*\d{4}\s*\d{4}\s*\d{4}\s*\d{4}\s*\d{4})\b/);
        if (mKey) {
            nfeAccessKey = mKey[1].replace(/\s+/g, '');
        } else {
            const mRaw = text.match(/\b(\d{44})\b/);
            if (mRaw) nfeAccessKey = mRaw[1];
        }
    }

    // Data de emissão (formato DD/MM/AAAA -> YYYY-MM-DD)
    let nfeDate = partialData && partialData.nfe_date ? partialData.nfe_date : '';
    if (!nfeDate) {
        const mDate = text.match(/(?:DATA\s+DE\s+EMISS[ÃA]O|EMISS[ÃA]O)\s*[:.]?\s*(\d{2})[\/\.](\d{2})[\/\.](\d{4})/i)
                   || text.match(/\b(\d{2})[\/\.](\d{2})[\/\.](\d{4})\b/);
        if (mDate) {
            nfeDate = `${mDate[3]}-${mDate[2]}-${mDate[1]}`;
        }
    }

    // DI / DUIMP (Declaração de Importação)
    let diNumber = partialData && partialData.di_number ? partialData.di_number : '';
    if (!diNumber) {
        const mDi = text.match(/\b(\d{2}\/\d{7}-\d|\d{2}BR\d{7,12})\b/i)
                 || text.match(/(?:D\.?I\.?|DECLARAÇÃO DE IMPORTAÇÃO|DECLARACAO DE IMPORTACAO)\s*[:.]?\s*([0-9\/\-]+)/i);
        if (mDi) diNumber = mDi[1].trim();
    }

    // Adição (ex: Adição 001, Adição 1, Adição nº 002)
    let additionNumber = partialData && partialData.addition_number ? String(partialData.addition_number).trim() : '';
    if (!additionNumber) {
        const mAd = text.match(/(?:ADIÇÃO|ADICAO|ADIÇÃO Nº|ADICAO Nº)\s*[:.]?\s*0*([1-9]\d{0,3})/i);
        if (mAd) additionNumber = mAd[1].trim();
    }

    // Valor Total da NF
    let totalValue = partialData && partialData.total_value ? parseFloat(partialData.total_value) : 0;
    if (!totalValue) {
        const mVal = text.match(/(?:VALOR\s+TOTAL\s+DA\s+NOTA|VLR\s+TOTAL)\s*[:.]?\s*(?:R\$\s*)?([\d.,]+)/i);
        if (mVal) {
            totalValue = parseDecimalSafely(mVal[1]) || 0;
        }
    }

    return {
        nfe_number: nfeNumber || '',
        nfe_series: partialData && partialData.nfe_series ? partialData.nfe_series : '1',
        nfe_date: nfeDate || '',
        nfe_access_key: nfeAccessKey || '',
        di_number: diNumber || '',
        addition_number: additionNumber || '',
        total_value: totalValue || 0,
        items: (partialData && Array.isArray(partialData.items)) ? partialData.items : []
    };
}

// Extração Inteligente de DANFE (XML ou PDF) via IA Multimodal e Parsers Especializados
async function extractDocaDanfeData(filePath, originalName = 'danfe.pdf', fileMime = 'application/pdf', orderId = null) {
    if (!fs.existsSync(filePath)) {
        throw new Error('Arquivo não encontrado no servidor.');
    }

    const lowerName = (originalName || '').toLowerCase();
    const isXml = lowerName.endsWith('.xml') || (fileMime && fileMime.includes('xml'));
    let fileContent = '';

    // 1. SE FOR XML: Extração nativa, instantânea e 100% precisa dos campos NF-e 4.00
    if (isXml) {
        try {
            fileContent = fs.readFileSync(filePath, 'utf8');
        } catch (e) {
            fileContent = '';
        }
    }

    if (fileContent && (fileContent.includes('<nfeProc') || fileContent.includes('<NFe') || fileContent.includes('<infNFe'))) {
        const nfeMatch = fileContent.match(/<nNF>(\d+)<\/nNF>/);
        const serieMatch = fileContent.match(/<serie>(\d+)<\/serie>/);
        const dhEmiMatch = fileContent.match(/<(?:dhEmi|dEmi)>([^<]+)<\/(?:dhEmi|dEmi)>/);
        const chNfeMatch = fileContent.match(/Id="NFe(\d{44})"/i) || fileContent.match(/<chNFe>(\d{44})<\/chNFe>/i);
        const diMatch = fileContent.match(/<nDI>([^<]+)<\/nDI>/);
        const adicaoMatch = fileContent.match(/<nAdicao>([^<]+)<\/nAdicao>/);
        const vNFMatch = fileContent.match(/<vNF>([^<]+)<\/vNF>/);

        const items = [];
        const detRegex = /<det[\s\S]*?<\/det>/g;
        let detMatch;
        let idx = 1;
        while ((detMatch = detRegex.exec(fileContent)) !== null) {
            const detChunk = detMatch[0];
            const cProd = (detChunk.match(/<cProd>([^<]+)<\/cProd>/) || [])[1] || '';
            const xProd = (detChunk.match(/<xProd>([^<]+)<\/xProd>/) || [])[1] || '';
            const ncm = (detChunk.match(/<NCM>([^<]+)<\/NCM>/) || [])[1] || '';
            const cfop = (detChunk.match(/<CFOP>([^<]+)<\/CFOP>/) || [])[1] || '';
            const qCom = parseFloat((detChunk.match(/<qCom>([^<]+)<\/qCom>/) || [])[1] || '1');
            const vUnCom = parseFloat((detChunk.match(/<vUnCom>([^<]+)<\/vUnCom>/) || [])[1] || '0');
            const vProd = parseFloat((detChunk.match(/<vProd>([^<]+)<\/vProd>/) || [])[1] || '0');
            const nDI = (detChunk.match(/<nDI>([^<]+)<\/nDI>/) || [])[1] || '';
            const nAdicao = (detChunk.match(/<nAdicao>([^<]+)<\/nAdicao>/) || [])[1] || '';
            items.push({
                item_no: idx++,
                code: cProd,
                description: xProd,
                ncm: ncm,
                cfop: cfop,
                qty: isNaN(qCom) ? 1 : qCom,
                unit_price: isNaN(vUnCom) ? 0 : vUnCom,
                total_price: isNaN(vProd) ? 0 : vProd,
                di_number: nDI || (diMatch ? diMatch[1] : ''),
                addition_number: nAdicao || (adicaoMatch ? adicaoMatch[1] : '')
            });
        }

        let dateVal = '';
        if (dhEmiMatch && dhEmiMatch[1]) {
            dateVal = dhEmiMatch[1].split('T')[0];
        }

        return {
            nfe_number: nfeMatch ? nfeMatch[1] : '',
            nfe_series: serieMatch ? serieMatch[1] : '1',
            nfe_date: dateVal,
            nfe_access_key: chNfeMatch ? chNfeMatch[1] : '',
            di_number: diMatch ? diMatch[1] : '',
            addition_number: adicaoMatch ? adicaoMatch[1] : '',
            total_value: vNFMatch ? parseFloat(vNFMatch[1]) : 0,
            items: items
        };
    }

    // 2. SE FOR PDF: Extrai texto e prepara multimodal nativo
    let extractedText = '';
    const isPdf = lowerName.endsWith('.pdf') || (fileMime && fileMime.includes('pdf'));
    if (isPdf) {
        try {
            const dataBuffer = fs.readFileSync(filePath);
            const pdfData = await pdfParse(dataBuffer);
            extractedText = pdfData.text || '';
        } catch (pdfErr) {
            console.warn('[DANFE OCR] Falha ao extrair texto com pdf-parse:', pdfErr.message);
        }
    }

    let inlinePart = null;
    try {
        const fileBuffer = fs.readFileSync(filePath);
        let mime = fileMime || 'application/pdf';
        if (lowerName.endsWith('.pdf') || (fileMime && fileMime.includes('pdf'))) {
            mime = 'application/pdf';
        } else if (lowerName.endsWith('.png')) {
            mime = 'image/png';
        } else if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
            mime = 'image/jpeg';
        }

        if (mime === 'application/pdf' || mime.startsWith('image/')) {
            inlinePart = {
                inlineData: {
                    mimeType: mime,
                    data: fileBuffer.toString('base64')
                }
            };
        }
    } catch (bufErr) {
        console.warn('[DANFE OCR] Falha ao codificar buffer para inlineData:', bufErr.message);
    }

    let targetOrder = null;
    let targetItems = [];
    if (orderId) {
        targetOrder = await dbGet('SELECT * FROM stock_orders WHERE id = ?', [orderId]);
        targetItems = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ? ORDER BY id ASC', [orderId]);
    }

    let danfeData = null;
    const apiKey = process.env.GEMINI_API_KEY;

    if (apiKey && apiKey.trim() !== '') {
        try {
            const prompt = `
Você é o Auditor Fiscal e de Entrada de Importação da Tecfag.
Sua missão é extrair com precisão cirúrgica de 100% todos os dados da NOTA FISCAL ELETRÔNICA DE ENTRADA / IMPORTAÇÃO (DANFE) anexada.

${targetOrder ? `ORDEM DE IMPORTAÇÃO: Container/PO: "${targetOrder.po_number}" | Fornecedor: "${targetOrder.supplier_name}"` : ''}
${targetItems.length > 0 ? `ITENS ESPERADOS NO CONTAINER:\n${targetItems.map(i => `* ID ${i.id}: SKU "${i.sku}" - "${i.description}" (Qtd: ${i.qty_shipped || i.qty_ordered})`).join('\n')}` : ''}

Texto Bruto Extraído do Documento:
"""
${extractedText.substring(0, 45000)}
"""

=======================================================
REGRAS OBRIGATÓRIAS DE EXTRAÇÃO:
=======================================================
1. "nfe_number": Número da NF-e (apenas números, remover zeros à esquerda se não fizerem parte do número oficial, ex: "000.052.926" -> "52926").
2. "nfe_series": Série da NF-e (ex: "1").
3. "nfe_date": Data de emissão da NF-e no formato YYYY-MM-DD.
4. "nfe_access_key": Chave de acesso de 44 dígitos numéricos (sem espaços ou traços).
5. "di_number": Número da Declaração de Importação (D.I.) ou DUIMP, frequentemente impresso nas Informações Complementares, Dados Adicionais ou no corpo dos itens (ex: 26/1849102-0, 24/0987654-3, 26BR0001...).
6. "addition_number": Número da Adição de importação correspondente a esta DANFE (se especificado, ex: "001", "1", "002").
7. "total_value": Valor total da NF-e (R$).
8. "items": Lista completa dos produtos faturados nesta DANFE:
   - "code": Código do produto na NF.
   - "description": Descrição da mercadoria na NF.
   - "ncm": Código NCM (8 dígitos).
   - "cfop": CFOP (ex: 3102, 3101, 1102).
   - "qty": Quantidade faturada.
   - "unit_price": Valor unitário em R$.
   - "total_price": Valor total em R$.
   - "di_number": Número da D.I. se especificado na linha.
   - "addition_number": Adição se especificada na linha.

Retorne EXCLUSIVAMENTE um objeto JSON válido no formato:
{
  "nfe_number": "52926",
  "nfe_series": "1",
  "nfe_date": "YYYY-MM-DD",
  "nfe_access_key": "44 digitos",
  "di_number": "26/1849102-0",
  "addition_number": "001",
  "total_value": 0.0,
  "items": [
    {
      "code": "PROD01",
      "description": "Descricao da maquina",
      "ncm": "8422.30.29",
      "cfop": "3102",
      "qty": 1,
      "unit_price": 0.0,
      "total_price": 0.0,
      "di_number": "26/1849102-0",
      "addition_number": "001"
    }
  ]
}
`;

            const contentsParts = [];
            if (inlinePart) contentsParts.push(inlinePart);
            contentsParts.push({ text: prompt });

            const candidateModels = [
                process.env.GEMINI_MODEL || 'gemini-1.5-flash',
                'gemini-flash-latest',
                'gemini-2.0-flash'
            ];

            for (const modelName of candidateModels) {
                try {
                    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
                    const payload = {
                        contents: [{ parts: contentsParts }],
                        generationConfig: { responseMimeType: "application/json" }
                    };

                    const aiRes = await fetch(geminiUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload)
                    });

                    if (aiRes.ok) {
                        const aiData = await aiRes.json();
                        if (aiData.candidates && aiData.candidates[0] && aiData.candidates[0].content && aiData.candidates[0].content.parts[0]) {
                            const rawText = aiData.candidates[0].content.parts[0].text;
                            let parsed = null;
                            try {
                                const firstBrace = rawText.indexOf('{');
                                const lastBrace = rawText.lastIndexOf('}');
                                if (firstBrace !== -1 && lastBrace !== -1) {
                                    parsed = JSON.parse(rawText.substring(firstBrace, lastBrace + 1));
                                } else {
                                    parsed = cleanAndParseJSON(rawText);
                                }
                            } catch (e) {
                                parsed = null;
                            }
                            if (parsed && (parsed.nfe_number || parsed.nfe_access_key || parsed.di_number)) {
                                danfeData = parsed;
                                break;
                            }
                        }
                    }
                } catch (mErr) {
                    console.warn(`[DANFE OCR] Modelo ${modelName} falhou:`, mErr.message);
                }
            }
        } catch (apiErr) {
            console.warn('[DANFE OCR] Erro geral na chamada Gemini:', apiErr.message);
        }
    }

    if (!danfeData || !danfeData.nfe_number) {
        danfeData = fallbackExtractDanfeFromText(extractedText, danfeData);
    }

    return danfeData;
}

// POST /api/supply-chain/extract-nfe-doca - Extração Inteligente de DANFE (PDF/XML) via IA
app.post('/api/supply-chain/extract-nfe-doca', authenticateToken, restrictToSupplyChain, supplyChainUpload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'Nenhum arquivo de DANFE (PDF ou XML) enviado.' });
    }

    const filePath = req.file.path;
    const fileMime = req.file.mimetype;
    const orderIdParam = req.body.order_id ? parseInt(req.body.order_id) : null;

    try {
        const extracted = await extractDocaDanfeData(filePath, req.file.originalname, fileMime, orderIdParam);
        
        extracted.file_path = 'uploads/' + req.file.filename;
        extracted.file_name = req.file.originalname;

        // Se houver order_id, cruzar dados com os itens cadastrados no container para sugerir De-Para
        let suggestions = {};
        if (orderIdParam) {
            const orderItems = await dbAll('SELECT * FROM stock_order_items WHERE order_id = ? ORDER BY id ASC', [orderIdParam]);
            const mappings = await dbAll('SELECT * FROM supplier_sku_mappings');
            
            for (const it of orderItems) {
                let suggestedSku = it.tecfag_sku || '';
                const cleanSuppSku = (it.sku || '').trim().toUpperCase();
                
                // 1. Procurar em supplier_sku_mappings
                if (!suggestedSku && cleanSuppSku) {
                    const foundMap = mappings.find(m => (m.supplier_sku || '').toUpperCase() === cleanSuppSku);
                    if (foundMap) suggestedSku = foundMap.tecfag_sku;
                }

                // 2. Procurar nos itens extraídos da DANFE
                if (!suggestedSku && extracted.items && extracted.items.length > 0) {
                    for (const danfeIt of extracted.items) {
                        const danfeCode = (danfeIt.code || '').trim().toUpperCase();
                        const danfeDesc = (danfeIt.description || '').toUpperCase();
                        if (danfeCode && cleanSuppSku && (danfeCode === cleanSuppSku || danfeDesc.includes(cleanSuppSku) || cleanSuppSku.includes(danfeCode))) {
                            suggestedSku = danfeCode;
                            break;
                        }
                    }
                }

                if (suggestedSku) {
                    suggestions[it.id] = suggestedSku;
                }
            }
        }
        extracted.suggestions = suggestions;

        res.json({
            success: true,
            extracted: extracted
        });
    } catch (err) {
        console.error('[EXTRACT-DANFE ERROR]', err);
        res.status(500).json({ error: 'Erro ao processar arquivo da DANFE: ' + err.message });
    }
});

// POST /api/supply-chain/orders/:id/add-nfe - Adiciona uma nova DANFE / Adição a uma ordem existente
app.post('/api/supply-chain/orders/:id/add-nfe', authenticateToken, restrictToSupplyChain, supplyChainUpload.single('nfe_file'), async (req, res) => {
    const orderId = req.params.id;
    const user = req.user ? req.user.username : 'Sistema';
    const {
        nfe_number,
        nfe_series,
        nfe_date,
        nfe_access_key,
        di_number,
        addition_number,
        total_value,
        items_json
    } = req.body;

    if (!nfe_number || !nfe_number.trim()) {
        return res.status(400).json({ error: 'O número da NF-e é obrigatório.' });
    }

    try {
        const order = await resolveOrMaterializeStockOrder(orderId, user);
        if (!order) {
            return res.status(404).json({ error: 'Ordem de importação não encontrada.' });
        }

        const now = new Date().toISOString();
        const nfeFilePath = req.file ? ('uploads/' + req.file.filename) : (req.body.file_path || null);
        const fileName = req.file ? req.file.originalname : (req.body.file_name || null);

        await dbRun(`INSERT INTO stock_order_nfes (
            order_id, nfe_number, nfe_series, nfe_date, nfe_access_key, di_number, addition_number, total_value, file_path, file_name, items_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            order.id,
            nfe_number.trim(),
            nfe_series || '1',
            nfe_date || now.split('T')[0],
            nfe_access_key ? nfe_access_key.trim() : null,
            di_number ? di_number.trim() : (order.di_number || null),
            addition_number ? addition_number.trim() : null,
            parseFloat(total_value) || 0.0,
            nfeFilePath,
            fileName,
            items_json || null,
            now
        ]);

        // Recalcular lista consolidada de NF-es no card da ordem
        const allNfes = await dbAll('SELECT DISTINCT nfe_number FROM stock_order_nfes WHERE order_id = ? ORDER BY id ASC', [order.id]);
        const consolidatedNfeNumbers = allNfes.map(x => x.nfe_number).join(', ');

        await dbRun('UPDATE stock_orders SET nfe_number = ?, updated_at = ? WHERE id = ?', [
            consolidatedNfeNumbers, now, order.id
        ]);

        if (order.project_code) {
            await syncProjectDanfeNumbersFromAllOrders(order.project_code);
        }

        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            now,
            '#10b981',
            `<strong>[DOCA TECFAG]</strong> Adicionada DANFE nº <strong>${nfe_number.trim()}</strong> (Adição: ${addition_number || '1'}) ao container/PO <strong>${order.po_number}</strong> (por ${user}).`
        ]);

        const updatedNfes = await dbAll('SELECT * FROM stock_order_nfes WHERE order_id = ? ORDER BY id ASC', [order.id]);
        res.json({ success: true, nfes: updatedNfes, consolidated_nfe_number: consolidatedNfeNumbers });
    } catch (err) {
        console.error('[ADD-NFE ERROR]', err);
        res.status(500).json({ error: 'Erro ao anexar NF-e adicional: ' + err.message });
    }
});

// DELETE /api/supply-chain/orders/:id/nfe/:nfeId - Remove uma DANFE / Adição vinculada
app.delete('/api/supply-chain/orders/:id/nfe/:nfeId', authenticateToken, restrictToSupplyChain, async (req, res) => {
    const { id: orderId, nfeId } = req.params;
    const user = req.user ? req.user.username : 'Sistema';

    try {
        const order = await resolveOrMaterializeStockOrder(orderId, user);
        if (!order) {
            return res.status(404).json({ error: 'Ordem de importação não encontrada.' });
        }

        const nfeRow = await dbGet('SELECT * FROM stock_order_nfes WHERE id = ? AND order_id = ?', [nfeId, order.id]);
        if (!nfeRow) {
            return res.status(404).json({ error: 'DANFE não encontrada nesta ordem.' });
        }

        await dbRun('DELETE FROM stock_order_nfes WHERE id = ?', [nfeId]);

        // Recalcular lista consolidada
        const remainingNfes = await dbAll('SELECT DISTINCT nfe_number FROM stock_order_nfes WHERE order_id = ? ORDER BY id ASC', [order.id]);
        const consolidatedNfeNumbers = remainingNfes.length > 0 ? remainingNfes.map(x => x.nfe_number).join(', ') : null;

        const now = new Date().toISOString();
        await dbRun('UPDATE stock_orders SET nfe_number = ?, updated_at = ? WHERE id = ?', [
            consolidatedNfeNumbers, now, order.id
        ]);

        if (order.project_code) {
            await syncProjectDanfeNumbersFromAllOrders(order.project_code);
        }

        await dbRun(`INSERT INTO logs (timestamp, color, text) VALUES (?, ?, ?)`, [
            now,
            '#ef4444',
            `<strong>[DOCA TECFAG]</strong> Removida DANFE nº <strong>${nfeRow.nfe_number}</strong> do container/PO <strong>${order.po_number}</strong> (por ${user}).`
        ]);

        const updatedNfes = await dbAll('SELECT * FROM stock_order_nfes WHERE order_id = ? ORDER BY id ASC', [order.id]);
        res.json({ success: true, nfes: updatedNfes, consolidated_nfe_number: consolidatedNfeNumbers });
    } catch (err) {
        console.error('[DELETE-NFE ERROR]', err);
        res.status(500).json({ error: 'Erro ao desvincular DANFE: ' + err.message });
    }
});

// Helper para cálculo inteligente da Fase do Projeto (Delega à Máquina Canônica)
function calculateProjectPhase(project) {
    return computeCanonicalProjectPhase(project);
}

// Helper para calcular status de validação técnica do projeto
function calculateProjectValidationStatus(project) {
    if (!project) return 'EM_HOMOLOGACAO';
    
    // Verifica se a Reunião de Alinhamento Técnico (checklist.customizacao) foi realizada
    let checklist = {};
    if (project.checklist) {
        try {
            checklist = typeof project.checklist === 'string' ? JSON.parse(project.checklist) : project.checklist;
        } catch (e) {
            checklist = {};
        }
    }
    
    if (!checklist.customizacao) {
        return 'EM_HOMOLOGACAO';
    }
    
    return 'HOMOLOGADO';
}

// ==========================================
// MÓDULO ISOLADO DE GESTÃO DE FROTA TECFAG (/frota, /motorista, /api/fleet/*)
// ==========================================
try {
    const registerFleetModule = require('./fleet/fleet-routes');
    registerFleetModule({
        app,
        mrpDb: db,
        authenticateToken,
        hashPassword,
        DB_DIR,
        getDirectorySize
    });
} catch (fleetInitErr) {
    console.error('[FLEET MODULE INIT ERROR] Falha isolada no módulo de frota (MRP segue 100% ativo):', fleetInitErr);
}

// ==========================================
// MÓDULO ISOLADO DE PEÇAS SOB ENCOMENDA & REPOSIÇÃO (/pecas, /api/parts/*)
// ==========================================
try {
    const registerPartsModule = require('./parts/parts-routes');
    registerPartsModule({
        app,
        mrpDb: db,
        authenticateToken,
        hashPassword,
        DB_DIR,
        getDirectorySize,
        skuNcmMap
    });
} catch (partsInitErr) {
    console.error('[PARTS MODULE INIT ERROR] Falha isolada no módulo de peças (MRP segue 100% ativo):', partsInitErr);
}

// ==========================================
// MÓDULO ISOLADO DE MÁQUINAS SEGREGADAS - LOCAL 0013 (/segregados, /api/segregated/*)
// ==========================================
try {
    const registerSegregatedModule = require('./segregated/segregated-routes');
    registerSegregatedModule({
        app,
        mrpDb: db,
        authenticateToken,
        DB_DIR,
        skuNcmMap
    });
} catch (segInitErr) {
    console.error('[SEGREGATED MODULE INIT ERROR] Falha isolada no módulo de segregados (MRP segue 100% ativo):', segInitErr);
}

// ==========================================
// MÓDULO DE ATUALIZAÇÃO SEMANAL DE PROJETOS & CADASTRO DE VENDEDORES (/api/weekly-updates/*)
// ==========================================
try {
    const registerWeeklyUpdatesModule = require('./weekly-updates/weekly-updates-routes');
    registerWeeklyUpdatesModule({
        app,
        mrpDb: db,
        authenticateToken
    });
} catch (weeklyInitErr) {
    console.error('[WEEKLY UPDATES MODULE INIT ERROR] Falha isolada no módulo de atualizações semanais (MRP segue 100% ativo):', weeklyInitErr);
}

// ==========================================
// MÓDULO DE FOLLOW-UP AUTOMÁTICO & PORTAL MAGIC LINK DE FORNECEDORES (/api/supplier-updates/* & /supplier-portal/:token)
// ==========================================
try {
    const registerSupplierUpdatesModule = require('./supplier-updates/supplier-updates-routes');
    registerSupplierUpdatesModule({
        app,
        mrpDb: db,
        authenticateToken,
        uploadsDir: UPLOADS_DIR
    });
} catch (supplierUpdatesInitErr) {
    console.error('[SUPPLIER UPDATES MODULE INIT ERROR] Falha isolada no módulo de follow-up de fornecedores (MRP segue 100% ativo):', supplierUpdatesInitErr);
}

// ==========================================
// MÓDULO ISOLADO DE AGENDA PESSOAL & GESTÃO MRP (/agenda, /api/agenda/*)
// ==========================================
try {
    const registerAgendaModule = require('./agenda/agenda-routes');
    registerAgendaModule({
        app,
        mrpDb: db,
        authenticateToken,
        DB_DIR
    });
} catch (agendaInitErr) {
    console.error('[AGENDA MODULE INIT ERROR] Falha isolada no módulo de agenda (MRP segue 100% ativo):', agendaInitErr);
}

// ==========================================
// MÓDULO PILOTO ISOLADO: CHECKLIST TÉCNICO & LIBERAÇÃO DE PEDIDOS (/checklist-pedidos, /api/order-checklist-test/*)
// ==========================================
try {
    const registerOrderChecklistTestModule = require('./checklist-teste/checklist-teste-routes');
    registerOrderChecklistTestModule({
        app,
        mrpDb: db,
        authenticateToken,
        DB_DIR
    });
} catch (checklistPilotInitErr) {
    console.error('[CHECKLIST PILOT INIT ERROR] Falha isolada no módulo piloto de checklist (MRP segue 100% ativo):', checklistPilotInitErr);
}

// ==========================================
// MÓDULO PILOTO ISOLADO: "EU SOU SUA VOZ AQUI" (/sou-sua-voz, /api/customer-voice-test/*)
// ==========================================
try {
    const registerCustomerVoiceTestModule = require('./voz-cliente-teste/voz-cliente-routes');
    registerCustomerVoiceTestModule({
        app,
        mrpDb: db,
        authenticateToken,
        DB_DIR
    });
} catch (voicePilotInitErr) {
    console.error('[VOICE PILOT INIT ERROR] Falha isolada no módulo piloto Eu Sou Sua Voz (MRP segue 100% ativo):', voicePilotInitErr);
}

// ==========================================
// MÓDULO UNIFICADO ISOLADO: "VOZ DA EQUIPE" — DIFICULDADES, BUROCRACIA & MELHORIAS (/melhorias-equipe/widget.js, /api/team-feedback/*)
// ==========================================
try {
    const registerTeamFeedbackModule = require('./melhorias-equipe/melhorias-routes');
    registerTeamFeedbackModule({
        app,
        mrpDb: db,
        authenticateToken,
        DB_DIR
    });
} catch (teamFeedbackInitErr) {
    console.error('[TEAM FEEDBACK INIT ERROR] Falha isolada no módulo Voz da Equipe (MRP segue 100% ativo):', teamFeedbackInitErr);
}

// ==========================================
// MÓDULO PILOTO EM TESTE (EXCLUSIVO GILSON): APROVAÇÃO DE CRÉDITO, ALÇADA & BALCÃO INTERNO (/credito-alcada, /api/credit-approval-test/*)
// ==========================================
try {
    const registerCreditApprovalTestModule = require('./credito-teste/credito-teste-routes');
    registerCreditApprovalTestModule({
        app,
        mrpDb: db,
        authenticateToken,
        DB_DIR
    });
} catch (creditPilotInitErr) {
    console.error('[CREDIT PILOT INIT ERROR] Falha isolada no módulo piloto de Crédito (MRP segue 100% ativo):', creditPilotInitErr);
}

app.get(['/manual-mrp', '/manual'], (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.sendFile(path.join(__dirname, 'manual_mrp_tecfag.html'));
});

// Middleware de tratamento global de erros (Multer, JSON parsing, etc.) garantindo respostas em JSON
app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ error: 'O arquivo enviado excede o limite máximo permitido (100MB).' });
        }
        return res.status(400).json({ error: `Erro no upload do arquivo: ${err.message}` });
    }
    if (err) {
        console.error('[UNHANDLED EXPRESS ERROR]:', err);
        return res.status(err.status || 500).json({ error: err.message || 'Erro interno ao processar requisição no servidor.' });
    }
    next();
});

// Inicialização do Servidor Express
app.listen(PORT, () => {
    console.log(`===================================================`);
    console.log(`Servidor MRP II da Tecfag rodando em: http://localhost:${PORT}`);
    console.log(`Banco SQLite ativo em: ${dbPath}`);
    console.log(`Pasta de uploads de arquivos: ${UPLOADS_DIR}`);
    console.log(`===================================================`);

    // Inicia a importação e extração de texto dos catálogos em segundo plano
    seedSupplierResources().catch(err => {
        console.error('[SEED ERROR] Falha ao rodar importação de catálogos padrão:', err.message);
    });
});
