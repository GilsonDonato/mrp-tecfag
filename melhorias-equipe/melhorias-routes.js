const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const nodemailer = require('nodemailer');

/**
 * Módulo Unificado & 100% Isolado: "VOZ DA EQUIPE — DESBUROCRATIZAÇÃO & MELHORIA CONTÍNUA"
 * - Banco SQLite próprio isolado: tecfag_melhorias.db (Modo WAL — zero risco de lock ou impacto no MRP principal)
 * - Anexos leves (áudios curtos ~90KB Opus/MP4 e prints opcionais) em disco persistente: melhorias_equipe_anexos/
 * - Canal confidencial direto com a Diretoria (Gilson): cada colaborador vê apenas os próprios envios e retornos;
 *   somente a Diretoria enxerga a Central Unificada de todos os 9 módulos.
 */
module.exports = function registerTeamFeedbackModule({
    app,
    mrpDb,
    authenticateToken,
    DB_DIR
}) {
    const FEEDBACK_DB_PATH = path.join(DB_DIR, 'tecfag_melhorias.db');
    const FEEDBACK_MEDIA_DIR = path.join(DB_DIR, 'melhorias_equipe_anexos');
    const WIDGET_JS_PATH = path.join(__dirname, 'widget.js');

    [DB_DIR, FEEDBACK_MEDIA_DIR].forEach((dir) => {
        if (!fs.existsSync(dir)) {
            try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
        }
    });

    const upload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 6 * 1024 * 1024 } // máx 6MB por arquivo
    });

    const fbDb = new sqlite3.Database(FEEDBACK_DB_PATH, (err) => {
        if (err) {
            console.error('[VOZ DA EQUIPE DB] Erro ao abrir banco isolado:', err.message);
        } else {
            console.log('[VOZ DA EQUIPE DB] Conectado ao banco isolado:', FEEDBACK_DB_PATH);
            initFeedbackDb();
        }
    });

    const fRun = (sql, params = []) => new Promise((resolve, reject) => {
        fbDb.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
    const fGet = (sql, params = []) => new Promise((resolve, reject) => {
        fbDb.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
    });
    const fAll = (sql, params = []) => new Promise((resolve, reject) => {
        fbDb.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });

    async function initFeedbackDb() {
        try {
            await fRun('PRAGMA journal_mode = WAL');
            await fRun(`
                CREATE TABLE IF NOT EXISTS team_feedback_items (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    category TEXT NOT NULL DEFAULT 'BUROCRACIA',
                    status TEXT NOT NULL DEFAULT 'NEW',
                    author_username TEXT NOT NULL,
                    author_display TEXT NOT NULL,
                    author_role TEXT DEFAULT '',
                    module_key TEXT NOT NULL DEFAULT 'MRP_PRINCIPAL',
                    module_label TEXT NOT NULL DEFAULT 'MRP Principal',
                    page_url TEXT DEFAULT '',
                    context_snapshot TEXT DEFAULT '',
                    message TEXT DEFAULT '',
                    audio_filename TEXT DEFAULT '',
                    audio_mime TEXT DEFAULT '',
                    audio_duration_sec REAL DEFAULT 0,
                    screenshot_filename TEXT DEFAULT '',
                    screenshot_mime TEXT DEFAULT '',
                    admin_reply TEXT DEFAULT '',
                    admin_replied_at TEXT DEFAULT '',
                    user_seen_reply INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
            `);
            await fRun(`CREATE INDEX IF NOT EXISTS idx_tf_author ON team_feedback_items(author_username)`);
            await fRun(`CREATE INDEX IF NOT EXISTS idx_tf_status ON team_feedback_items(status)`);
        } catch (err) {
            console.error('[VOZ DA EQUIPE DB] Falha ao inicializar tabela:', err.message);
        }
    }

    // Exclusivo para o Gilson (Diretoria) — garante confidencialidade total dos colaboradores
    function isFeedbackDirector(user) {
        if (!user) return false;
        const u = String(user.username || '').toLowerCase().trim();
        return u === 'admin' || u === 'gilson' || u === 'gilson@tecfag.com.br';
    }

    const KNOWN_DISPLAY_NAMES = {
        'admin': 'Gilson Donato (Diretoria)',
        'gilson': 'Gilson Donato (Diretoria)',
        'gilson@tecfag.com.br': 'Gilson Donato (Diretoria)',
        'jerlayne': 'Jerlayne (RH / DHO)',
        'rh@tecfag.com.br': 'Jerlayne (RH / DHO)',
        'dho@tecfag.com.br': 'Jerlayne (RH / DHO)',
        'recepcao': 'Recepção (Roseli & Equipe)',
        'recepcao@tecfag.com.br': 'Recepção (Roseli & Equipe)',
        'roseli': 'Roseli (Recepção)',
        'rodeli': 'Roseli (Recepção)',
        'vendas9': 'Vinícius Vidotti (Gerente Comercial)',
        'vendas9@tecfag.com.br': 'Vinícius Vidotti (Gerente Comercial)',
        'vendas6': 'Patrícia (Pós-Venda / Qualidade)',
        'contato@tecfag.com.br': 'Patrícia (Pós-Venda / Qualidade)',
        'jhenifer': 'Jhenifer (Importação & Comex)',
        'adm@tecfag.com.br': 'Jhenifer (Importação & Comex)',
        'financeiro3@tecfag.com.br': 'Fernanda Cristina (Financeiro)',
        'fernanda': 'Fernanda Cristina (Financeiro)',
        'marcio': 'Márcio Floriano (Expedição / Estoque)',
        'almoxarifado2@tecfag.com.br': 'Márcio Floriano (Expedição / Estoque)',
        'assistencia@tecfag.com.br': 'Raiane (Assistência Técnica)',
        'apoiocomercial3@tecfag.com.br': 'Rafaela (Back Office Comercial)',
        'suporte2': 'Tarcísio (TI / Sistemas)',
        'suporte2@tecfag.com.br': 'Tarcísio (TI / Sistemas)',
        'heilio': 'Heilio (Assistência Técnica)',
        'assistencia6@tecfag.com.br': 'Heilio (Assistência Técnica)',
        'vendas1': 'Denis Menezes (Comercial)',
        'vendas1@tecfag.com.br': 'Denis Menezes (Comercial)',
        'vendas3': 'Melissa Gomes (Comercial)',
        'vendas3@tecfag.com.br': 'Melissa Gomes (Comercial)',
        'vendas4': 'Jhordan Rueda (Comercial)',
        'vendas4@tecfag.com.br': 'Jhordan Rueda (Comercial)',
        'vendas7': 'Beatriz Ribeiro (Comercial)',
        'vendas7@tecfag.com.br': 'Beatriz Ribeiro (Comercial)',
        'vendas8': 'Pamela Titato (Comercial)',
        'vendas8@tecfag.com.br': 'Pamela Titato (Comercial)',
        'vendas12': 'Victor Goes (Comercial)',
        'vendas12@tecfag.com.br': 'Victor Goes (Comercial)',
        'vendas14': 'Diana Vieira (Comercial)',
        'vendas14@tecfag.com.br': 'Diana Vieira (Comercial)',
        'vendas15': 'Déborah Rayane (Comercial)',
        'vendas15@tecfag.com.br': 'Déborah Rayane (Comercial)',
        'vendas16': 'Denise Gomes (Comercial)',
        'vendas16@tecfag.com.br': 'Denise Gomes (Comercial)',
        'vendas17': 'Marcelo Nardeli (Comercial)',
        'vendas17@tecfag.com.br': 'Marcelo Nardeli (Comercial)',
        'vendas18': 'Guilherme Bertola (Peças / Comercial)',
        'vendas18@tecfag.com.br': 'Guilherme Bertola (Peças / Comercial)',
        'vendas19': 'Lucas Rosenvaldo (Comercial)',
        'vendas19@tecfag.com.br': 'Lucas Rosenvaldo (Comercial)',
        'vendas20': 'Adriano Ordonho (Comercial)',
        'vendas20@tecfag.com.br': 'Adriano Ordonho (Comercial)',
        'vendas21': 'Keicy Cardoso (Comercial)',
        'vendas21@tecfag.com.br': 'Keicy Cardoso (Comercial)',
        'vendas22': 'Evelyn Silveira (Comercial)',
        'vendas22@tecfag.com.br': 'Evelyn Silveira (Comercial)'
    };

    function resolveFriendlyDisplay(user) {
        if (!user) return 'Colaborador';
        if (user.isQrFloor && user.qrTechName) {
            return `${user.qrTechName} (Oficina QR)`;
        }
        const u = String(user.username || '').toLowerCase().trim();
        if (KNOWN_DISPLAY_NAMES[u]) return KNOWN_DISPLAY_NAMES[u];
        const shortPart = u.split('@')[0];
        if (KNOWN_DISPLAY_NAMES[shortPart]) return KNOWN_DISPLAY_NAMES[shortPart];
        const pretty = shortPart ? (shortPart.charAt(0).toUpperCase() + shortPart.slice(1)) : 'Colaborador';
        return user.role ? `${pretty} (${user.role})` : pretty;
    }

    // Autenticação híbrida: usa sessão oficial do MRP OU identificação do Técnico no QR de Segregados (chão de fábrica)
    function authenticateFeedbackActor(req, res, next) {
        const authHeader = req.headers['authorization'];
        const hasToken = (authHeader && authHeader.split(' ')[1]) || req.headers['x-access-token'] || req.query.token || req.headers['x-test-user'];
        if (hasToken) {
            return authenticateToken(req, res, next);
        }

        const rawQrId = String(req.headers['x-qr-tech-id'] || req.query.qr_tech_id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
        const rawQrName = decodeURIComponent(String(req.headers['x-qr-tech-name'] || req.query.qr_tech_name || '')).trim().slice(0, 80);
        if (rawQrId) {
            req.user = {
                username: `qr_tech_${rawQrId}`,
                role: 'OFICINA_QR',
                isQrFloor: true,
                qrTechName: rawQrName || `Técnico #${rawQrId}`
            };
            return next();
        }

        return res.status(401).json({ error: 'Sessão não identificada. Faça login ou selecione o técnico.' });
    }

    const MODULE_CATALOG = {
        MRP_PRINCIPAL: 'MRP Principal (Projetos & Estoque)',
        PECAS: 'Peças Sob Encomenda & Reposição',
        SEGREGADOS: 'Máquinas Segregadas (Local 0013)',
        SEGREGADOS_QR: 'Oficina QR Code (Chão de Fábrica)',
        FROTA: 'Central de Gestão de Frota',
        MOTORISTA: 'App do Motorista (Frota)',
        AGENDA: 'Minha Agenda & Marcos MRP',
        CHECKLIST: 'Checklist Técnico & Pedidos',
        RECEPCAO: 'Central da Recepção / Sou Sua Voz',
        CREDITO: 'Aprovação de Crédito & Balcão Interno'
    };

    const VALID_CATEGORIES = new Set(['BUROCRACIA', 'ERRO', 'IDEIA']);
    const VALID_STATUSES = new Set(['NEW', 'ANALYZING', 'RESOLVED']);

    async function sendUrgentErrorAlertEmail(item) {
        if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return;
        try {
            const transporter = nodemailer.createTransport({
                host: process.env.SMTP_HOST,
                port: parseInt(process.env.SMTP_PORT, 10) || 587,
                secure: process.env.SMTP_SECURE === 'true',
                auth: {
                    user: process.env.SMTP_USER,
                    pass: process.env.SMTP_PASS
                },
                tls: { rejectUnauthorized: false }
            });
            const toEmail = process.env.FEEDBACK_DIRECTOR_EMAIL || 'gilson@tecfag.com.br';
            const hasAudio = item.audio_filename ? `Sim (${Math.round(item.audio_duration_sec || 0)}s gravados — ouça no painel Voz da Equipe)` : 'Não';
            const hasImg = item.screenshot_filename ? 'Sim (anexado no painel)' : 'Não';
            await transporter.sendMail({
                from: `"Voz da Equipe • Tecfag MRP" <${process.env.SMTP_USER}>`,
                to: toEmail,
                subject: `🚨 [Travou / Erro] ${item.module_label} — ${item.author_display}`,
                html: `
                    <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;color:#0f172a;">
                        <h3 style="margin:0 0 8px;color:#dc2626;">🚨 Relato de Erro / Travamento na Tela</h3>
                        <p style="margin:4px 0;font-size:14px;"><strong>Colaborador:</strong> ${item.author_display}</p>
                        <p style="margin:4px 0;font-size:14px;"><strong>Módulo:</strong> ${item.module_label}</p>
                        <p style="margin:4px 0;font-size:14px;"><strong>Onde estava na hora:</strong> ${item.context_snapshot || item.page_url || '-'}</p>
                        <p style="margin:4px 0;font-size:14px;"><strong>Áudio gravado:</strong> ${hasAudio} &nbsp;|&nbsp; <strong>Print:</strong> ${hasImg}</p>
                        <div style="margin-top:12px;padding:12px 14px;background:#ffffff;border-left:4px solid #dc2626;border-radius:6px;font-size:14px;">
                            ${(item.message || '(Relato enviado por áudio — clique em Voz da Equipe no MRP para ouvir)').replace(/</g, '&lt;')}
                        </div>
                    </div>
                `
            });
        } catch (err) {
            console.warn('[VOZ DA EQUIPE] Aviso: falha não-bloqueante ao enviar e-mail de erro:', err.message);
        }
    }

    function formatItemForClient(row) {
        return {
            id: row.id,
            category: row.category,
            status: row.status,
            author_username: row.author_username,
            author_display: row.author_display,
            author_role: row.author_role,
            module_key: row.module_key,
            module_label: row.module_label,
            page_url: row.page_url,
            context_snapshot: row.context_snapshot,
            message: row.message,
            has_audio: !!row.audio_filename,
            audio_filename: row.audio_filename || '',
            audio_duration_sec: Number(row.audio_duration_sec) || 0,
            has_screenshot: !!row.screenshot_filename,
            screenshot_filename: row.screenshot_filename || '',
            admin_reply: row.admin_reply || '',
            admin_replied_at: row.admin_replied_at || '',
            user_seen_reply: Number(row.user_seen_reply) === 1,
            created_at: row.created_at,
            updated_at: row.updated_at
        };
    }

    function buildAdminSummary(rows) {
        const summary = {
            total: rows.length,
            new_count: 0,
            analyzing_count: 0,
            resolved_count: 0,
            erro_open_count: 0,
            burocracia_open_count: 0,
            ideia_open_count: 0,
            by_module: {}
        };
        rows.forEach((r) => {
            if (r.status === 'NEW') summary.new_count++;
            else if (r.status === 'ANALYZING') summary.analyzing_count++;
            else if (r.status === 'RESOLVED') summary.resolved_count++;

            if (r.status !== 'RESOLVED') {
                if (r.category === 'ERRO') summary.erro_open_count++;
                else if (r.category === 'BUROCRACIA') summary.burocracia_open_count++;
                else summary.ideia_open_count++;
            }

            if (!summary.by_module[r.module_key]) {
                summary.by_module[r.module_key] = {
                    module_key: r.module_key,
                    module_label: r.module_label,
                    total: 0,
                    open: 0,
                    new_count: 0
                };
            }
            summary.by_module[r.module_key].total++;
            if (r.status !== 'RESOLVED') summary.by_module[r.module_key].open++;
            if (r.status === 'NEW') summary.by_module[r.module_key].new_count++;
        });
        return summary;
    }

    // Script JS do Widget Universal
    app.get('/melhorias-equipe/widget.js', (req, res) => {
        res.set('Cache-Control', 'no-cache, must-revalidate');
        res.type('application/javascript');
        res.sendFile(WIDGET_JS_PATH);
    });

    // Bootstrap & Lista (Retorna apenas os envios do próprio colaborador; se for Gilson, retorna também a Central Completa)
    app.get('/api/team-feedback/bootstrap', authenticateFeedbackActor, async (req, res) => {
        try {
            const isDirector = isFeedbackDirector(req.user);
            const uname = String(req.user.username || '').toLowerCase().trim();

            const myRows = await fAll(
                `SELECT * FROM team_feedback_items WHERE LOWER(author_username) = ? ORDER BY id DESC LIMIT 40`,
                [uname]
            );
            const unreadRepliesCount = myRows.filter((r) => Number(r.user_seen_reply) === 0).length;

            let allItems = null;
            let adminSummary = null;
            if (isDirector) {
                const allRows = await fAll(`SELECT * FROM team_feedback_items ORDER BY CASE WHEN status = 'NEW' THEN 0 WHEN status = 'ANALYZING' THEN 1 ELSE 2 END ASC, id DESC LIMIT 300`);
                allItems = allRows.map(formatItemForClient);
                adminSummary = buildAdminSummary(allRows);
            }

            res.json({
                actor: {
                    username: req.user.username,
                    displayName: resolveFriendlyDisplay(req.user),
                    isDirector
                },
                myItems: myRows.map(formatItemForClient),
                unreadRepliesCount,
                adminSummary,
                allItems
            });
        } catch (err) {
            res.status(500).json({ error: 'Falha ao carregar Voz da Equipe: ' + err.message });
        }
    });

    // Envio de nova dificuldade / passo burocrático / sugestão (Texto e/ou Áudio até 45s + Print opcional)
    app.post(
        '/api/team-feedback',
        authenticateFeedbackActor,
        upload.fields([
            { name: 'audio', maxCount: 1 },
            { name: 'screenshot', maxCount: 1 }
        ]),
        async (req, res) => {
            try {
                const rawCat = String((req.body && req.body.category) || 'BUROCRACIA').toUpperCase().trim();
                const category = VALID_CATEGORIES.has(rawCat) ? rawCat : 'BUROCRACIA';
                const rawModKey = String((req.body && req.body.module_key) || 'MRP_PRINCIPAL').toUpperCase().trim();
                const moduleKey = MODULE_CATALOG[rawModKey] ? rawModKey : 'MRP_PRINCIPAL';
                const moduleLabel = MODULE_CATALOG[moduleKey];
                const message = String((req.body && req.body.message) || '').trim().slice(0, 2500);
                const pageUrl = String((req.body && req.body.page_url) || '').trim().slice(0, 300);
                const contextSnapshot = String((req.body && req.body.context_snapshot) || '').trim().slice(0, 400);
                const audioDurationSec = Math.max(0, Math.min(60, parseFloat((req.body && req.body.audio_duration_sec) || '0') || 0));

                const audioFile = req.files && req.files.audio && req.files.audio[0] ? req.files.audio[0] : null;
                const imgFile = req.files && req.files.screenshot && req.files.screenshot[0] ? req.files.screenshot[0] : null;

                if (!message && !audioFile) {
                    return res.status(400).json({ error: 'Grave um áudio curto ou escreva pelo menos uma frase sobre a dificuldade ou sugestão.' });
                }

                let savedAudioName = '';
                let savedAudioMime = '';
                if (audioFile && audioFile.buffer && audioFile.buffer.length > 0) {
                    const mime = String(audioFile.mimetype || 'audio/webm').toLowerCase();
                    if (!mime.startsWith('audio/') && !mime.includes('webm') && !mime.includes('ogg') && !mime.includes('mp4')) {
                        return res.status(400).json({ error: 'Formato de áudio inválido.' });
                    }
                    const ext = mime.includes('mp4') || mime.includes('m4a') ? '.m4a' : (mime.includes('ogg') ? '.ogg' : (mime.includes('mpeg') ? '.mp3' : '.webm'));
                    savedAudioName = `voz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
                    savedAudioMime = mime;
                    fs.writeFileSync(path.join(FEEDBACK_MEDIA_DIR, savedAudioName), audioFile.buffer);
                }

                let savedImgName = '';
                let savedImgMime = '';
                if (imgFile && imgFile.buffer && imgFile.buffer.length > 0) {
                    const mime = String(imgFile.mimetype || 'image/png').toLowerCase();
                    if (!mime.startsWith('image/')) {
                        return res.status(400).json({ error: 'O anexo visual precisa ser uma imagem (PNG, JPG ou WebP).' });
                    }
                    const ext = mime.includes('jpeg') || mime.includes('jpg') ? '.jpg' : (mime.includes('webp') ? '.webp' : '.png');
                    savedImgName = `print_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
                    savedImgMime = mime;
                    fs.writeFileSync(path.join(FEEDBACK_MEDIA_DIR, savedImgName), imgFile.buffer);
                }

                const nowIso = new Date().toISOString();
                const authorUsername = String(req.user.username || '').toLowerCase().trim();
                const authorDisplay = resolveFriendlyDisplay(req.user);
                const authorRole = String(req.user.role || '').trim();

                const ins = await fRun(
                    `INSERT INTO team_feedback_items (
                        category, status, author_username, author_display, author_role,
                        module_key, module_label, page_url, context_snapshot, message,
                        audio_filename, audio_mime, audio_duration_sec,
                        screenshot_filename, screenshot_mime,
                        admin_reply, admin_replied_at, user_seen_reply,
                        created_at, updated_at
                    ) VALUES (?, 'NEW', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', 1, ?, ?)`,
                    [
                        category, authorUsername, authorDisplay, authorRole,
                        moduleKey, moduleLabel, pageUrl, contextSnapshot, message,
                        savedAudioName, savedAudioMime, audioDurationSec,
                        savedImgName, savedImgMime,
                        nowIso, nowIso
                    ]
                );

                const created = await fGet(`SELECT * FROM team_feedback_items WHERE id = ?`, [ins.lastID]);
                if (category === 'ERRO' && created) {
                    sendUrgentErrorAlertEmail(created);
                }

                res.json({
                    success: true,
                    item: formatItemForClient(created)
                });
            } catch (err) {
                res.status(500).json({ error: 'Erro ao registrar envio: ' + err.message });
            }
        }
    );

    // Colaborador marca respostas da Diretoria como vistas
    app.post('/api/team-feedback/mark-seen', authenticateFeedbackActor, async (req, res) => {
        try {
            const uname = String(req.user.username || '').toLowerCase().trim();
            await fRun(`UPDATE team_feedback_items SET user_seen_reply = 1 WHERE LOWER(author_username) = ? AND user_seen_reply = 0`, [uname]);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Diretoria (Gilson) atualiza status (NEW / ANALYZING / RESOLVED) e envia retorno de 1 linha ao colaborador
    app.put('/api/team-feedback/:id/admin', authenticateFeedbackActor, async (req, res) => {
        try {
            if (!isFeedbackDirector(req.user)) {
                return res.status(403).json({ error: 'Apenas a Diretoria pode responder ou alterar status na Central.' });
            }
            const id = parseInt(req.params.id, 10);
            const existing = await fGet(`SELECT * FROM team_feedback_items WHERE id = ?`, [id]);
            if (!existing) return res.status(404).json({ error: 'Registro não encontrado.' });

            const rawStatus = String((req.body && req.body.status) || existing.status).toUpperCase().trim();
            const nextStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : existing.status;
            const nextReply = req.body && req.body.admin_reply !== undefined
                ? String(req.body.admin_reply || '').trim().slice(0, 1200)
                : existing.admin_reply;

            const nowIso = new Date().toISOString();
            const changedMeaningfully = (nextStatus !== existing.status && nextStatus !== 'NEW') || (nextReply && nextReply !== existing.admin_reply);
            const nextSeen = changedMeaningfully ? 0 : existing.user_seen_reply;
            const repliedAt = nextReply ? nowIso : existing.admin_replied_at;

            await fRun(
                `UPDATE team_feedback_items
                 SET status = ?, admin_reply = ?, admin_replied_at = ?, user_seen_reply = ?, updated_at = ?
                 WHERE id = ?`,
                [nextStatus, nextReply, repliedAt, nextSeen, nowIso, id]
            );

            const updated = await fGet(`SELECT * FROM team_feedback_items WHERE id = ?`, [id]);
            res.json({ success: true, item: formatItemForClient(updated) });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Exclusão (Diretoria pode excluir qualquer item; colaborador pode excluir o próprio enquanto ainda estiver NEW)
    app.delete('/api/team-feedback/:id', authenticateFeedbackActor, async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const existing = await fGet(`SELECT * FROM team_feedback_items WHERE id = ?`, [id]);
            if (!existing) return res.status(404).json({ error: 'Registro não encontrado.' });

            const isDirector = isFeedbackDirector(req.user);
            const uname = String(req.user.username || '').toLowerCase().trim();
            if (!isDirector && (existing.author_username.toLowerCase() !== uname || existing.status !== 'NEW')) {
                return res.status(403).json({ error: 'Sem permissão para remover este item.' });
            }

            [existing.audio_filename, existing.screenshot_filename].forEach((fn) => {
                if (fn) {
                    const fp = path.join(FEEDBACK_MEDIA_DIR, path.basename(fn));
                    if (fs.existsSync(fp)) {
                        try { fs.unlinkSync(fp); } catch (e) {}
                    }
                }
            });

            await fRun(`DELETE FROM team_feedback_items WHERE id = ?`, [id]);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Stream protegido de áudio e print (acessível apenas pela Diretoria ou pelo próprio autor)
    app.get('/api/team-feedback/media/:filename', authenticateFeedbackActor, async (req, res) => {
        try {
            const safeName = path.basename(String(req.params.filename || '').trim());
            if (!safeName) return res.status(400).end();

            const row = await fGet(
                `SELECT * FROM team_feedback_items WHERE audio_filename = ? OR screenshot_filename = ? LIMIT 1`,
                [safeName, safeName]
            );
            if (!row) return res.status(404).json({ error: 'Anexo não encontrado.' });

            const isDirector = isFeedbackDirector(req.user);
            const uname = String(req.user.username || '').toLowerCase().trim();
            if (!isDirector && row.author_username.toLowerCase() !== uname) {
                return res.status(403).json({ error: 'Acesso confidencial restrito à Diretoria e ao autor.' });
            }

            const fullPath = path.join(FEEDBACK_MEDIA_DIR, safeName);
            if (!fs.existsSync(fullPath)) return res.status(404).json({ error: 'Arquivo não encontrado no disco.' });

            res.set('Cache-Control', 'private, max-age=3600');
            res.sendFile(fullPath);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
};
