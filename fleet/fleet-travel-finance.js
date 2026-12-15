'use strict';

// ============================================================================
// MOTOR DE CÁLCULO DE VIAGENS, RODÍZIO MUNICIPAL DE SP, ROTAS & AUDITORIA 48H
// Tecfag & Valem — Integrado ao Módulo de Frota (/reservar, /motorista, /frota)
// ============================================================================

const BRT_OFFSET_MS = -3 * 60 * 60 * 1000; // Horário de Brasília (UTC-3 fixo no servidor Render)

function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
}

function stripAccents(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
}

function normalizeCityKey(raw) {
    return stripAccents(raw)
        .toLowerCase()
        .replace(/\s*[-/,]\s*[a-z]{2}\s*$/i, '') // remove "- SP", "/SP", ", SP" no final p/ chave base
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractUf(raw) {
    const m = String(raw || '').trim().match(/(?:[-/,]\s*|\s+)([A-Za-z]{2})$/);
    if (m) {
        const uf = m[1].toUpperCase();
        const validUfs = new Set([
            'AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG',
            'PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'
        ]);
        if (validUfs.has(uf)) return uf;
    }
    return 'SP';
}

// Distâncias rodoviárias reais (somente IDA em km) saindo da Matriz Tecfag em Bauru/SP
// (Rua Léo Greatti Neto, 1-130, Distrito Industrial, Bauru - SP)
const KNOWN_CITIES_FROM_BAURU = [
    { city: 'Bauru', uf: 'SP', oneWayKm: 12, zone: 'LOCAL_BAURU' },
    { city: 'Agudos', uf: 'SP', oneWayKm: 20, zone: 'OTHER' },
    { city: 'Piratininga', uf: 'SP', oneWayKm: 18, zone: 'OTHER' },
    { city: 'Pederneiras', uf: 'SP', oneWayKm: 32, zone: 'OTHER' },
    { city: 'Duartina', uf: 'SP', oneWayKm: 40, zone: 'OTHER' },
    { city: 'Lençóis Paulista', uf: 'SP', oneWayKm: 45, zone: 'OTHER' },
    { city: 'Macatuba', uf: 'SP', oneWayKm: 50, zone: 'OTHER' },
    { city: 'Jaú', uf: 'SP', oneWayKm: 54, zone: 'OTHER' },
    { city: 'Barra Bonita', uf: 'SP', oneWayKm: 72, zone: 'OTHER' },
    { city: 'Igaraçu do Tietê', uf: 'SP', oneWayKm: 73, zone: 'OTHER' },
    { city: 'Bariri', uf: 'SP', oneWayKm: 64, zone: 'OTHER' },
    { city: 'Ibitinga', uf: 'SP', oneWayKm: 92, zone: 'OTHER' },
    { city: 'Botucatu', uf: 'SP', oneWayKm: 94, zone: 'OTHER' },
    { city: 'São Manuel', uf: 'SP', oneWayKm: 74, zone: 'OTHER' },
    { city: 'Garça', uf: 'SP', oneWayKm: 74, zone: 'OTHER' },
    { city: 'Marília', uf: 'SP', oneWayKm: 106, zone: 'OTHER' },
    { city: 'Lins', uf: 'SP', oneWayKm: 108, zone: 'OTHER' },
    { city: 'Promissão', uf: 'SP', oneWayKm: 122, zone: 'OTHER' },
    { city: 'Avaré', uf: 'SP', oneWayKm: 122, zone: 'OTHER' },
    { city: 'Santa Cruz do Rio Pardo', uf: 'SP', oneWayKm: 112, zone: 'OTHER' },
    { city: 'Ourinhos', uf: 'SP', oneWayKm: 126, zone: 'OTHER' },
    { city: 'Assis', uf: 'SP', oneWayKm: 182, zone: 'OTHER' },
    { city: 'Tupã', uf: 'SP', oneWayKm: 180, zone: 'OTHER' },
    { city: 'Penápolis', uf: 'SP', oneWayKm: 170, zone: 'OTHER' },
    { city: 'Birigui', uf: 'SP', oneWayKm: 208, zone: 'OTHER' },
    { city: 'Araçatuba', uf: 'SP', oneWayKm: 222, zone: 'OTHER' },
    { city: 'Presidente Prudente', uf: 'SP', oneWayKm: 282, zone: 'OTHER' },
    { city: 'Araraquara', uf: 'SP', oneWayKm: 132, zone: 'OTHER' },
    { city: 'Matão', uf: 'SP', oneWayKm: 146, zone: 'OTHER' },
    { city: 'São Carlos', uf: 'SP', oneWayKm: 154, zone: 'OTHER' },
    { city: 'Jaboticabal', uf: 'SP', oneWayKm: 188, zone: 'OTHER' },
    { city: 'Bebedouro', uf: 'SP', oneWayKm: 224, zone: 'OTHER' },
    { city: 'Barretos', uf: 'SP', oneWayKm: 264, zone: 'OTHER' },
    { city: 'Catanduva', uf: 'SP', oneWayKm: 172, zone: 'OTHER' },
    { city: 'Novo Horizonte', uf: 'SP', oneWayKm: 132, zone: 'OTHER' },
    { city: 'São José do Rio Preto', uf: 'SP', oneWayKm: 224, zone: 'OTHER' },
    { city: 'Votuporanga', uf: 'SP', oneWayKm: 308, zone: 'OTHER' },
    { city: 'Fernandópolis', uf: 'SP', oneWayKm: 338, zone: 'OTHER' },
    { city: 'Ribeirão Preto', uf: 'SP', oneWayKm: 218, zone: 'OTHER' },
    { city: 'Sertãozinho', uf: 'SP', oneWayKm: 212, zone: 'OTHER' },
    { city: 'Franca', uf: 'SP', oneWayKm: 305, zone: 'OTHER' },
    { city: 'Piracicaba', uf: 'SP', oneWayKm: 186, zone: 'OTHER' },
    { city: 'Rio Claro', uf: 'SP', oneWayKm: 198, zone: 'OTHER' },
    { city: 'Araras', uf: 'SP', oneWayKm: 222, zone: 'OTHER' },
    { city: 'Leme', uf: 'SP', oneWayKm: 232, zone: 'OTHER' },
    { city: 'Pirassununga', uf: 'SP', oneWayKm: 252, zone: 'OTHER' },
    { city: 'Limeira', uf: 'SP', oneWayKm: 215, zone: 'OTHER' },
    { city: 'Americana', uf: 'SP', oneWayKm: 225, zone: 'OTHER' },
    { city: "Santa Bárbara d'Oeste", uf: 'SP', oneWayKm: 218, zone: 'OTHER' },
    { city: 'Sumaré', uf: 'SP', oneWayKm: 238, zone: 'OTHER' },
    { city: 'Hortolândia', uf: 'SP', oneWayKm: 242, zone: 'OTHER' },
    { city: 'Paulínia', uf: 'SP', oneWayKm: 262, zone: 'OTHER' },
    { city: 'Campinas', uf: 'SP', oneWayKm: 255, zone: 'OTHER' },
    { city: 'Valinhos', uf: 'SP', oneWayKm: 265, zone: 'OTHER' },
    { city: 'Vinhedo', uf: 'SP', oneWayKm: 272, zone: 'OTHER' },
    { city: 'Louveira', uf: 'SP', oneWayKm: 278, zone: 'OTHER' },
    { city: 'Jundiaí', uf: 'SP', oneWayKm: 286, zone: 'OTHER' },
    { city: 'Itupeva', uf: 'SP', oneWayKm: 278, zone: 'OTHER' },
    { city: 'Atibaia', uf: 'SP', oneWayKm: 325, zone: 'OTHER' },
    { city: 'Bragança Paulista', uf: 'SP', oneWayKm: 342, zone: 'OTHER' },
    { city: 'Mogi Guaçu', uf: 'SP', oneWayKm: 295, zone: 'OTHER' },
    { city: 'Mogi Mirim', uf: 'SP', oneWayKm: 288, zone: 'OTHER' },
    { city: 'Tatuí', uf: 'SP', oneWayKm: 205, zone: 'OTHER' },
    { city: 'Itapetininga', uf: 'SP', oneWayKm: 218, zone: 'OTHER' },
    { city: 'Porto Feliz', uf: 'SP', oneWayKm: 225, zone: 'OTHER' },
    { city: 'Itu', uf: 'SP', oneWayKm: 235, zone: 'OTHER' },
    { city: 'Salto', uf: 'SP', oneWayKm: 240, zone: 'OTHER' },
    { city: 'Indaiatuba', uf: 'SP', oneWayKm: 252, zone: 'OTHER' },
    { city: 'Sorocaba', uf: 'SP', oneWayKm: 244, zone: 'OTHER' },
    { city: 'Votorantim', uf: 'SP', oneWayKm: 248, zone: 'OTHER' },
    { city: 'São Roque', uf: 'SP', oneWayKm: 282, zone: 'OTHER' },
    // Capital e Grande São Paulo (Regras de Rodízio Municipal SP)
    { city: 'São Paulo', uf: 'SP', oneWayKm: 330, zone: 'SP_CAPITAL' },
    { city: 'Barueri', uf: 'SP', oneWayKm: 308, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Alphaville (Barueri)', uf: 'SP', oneWayKm: 308, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Santana de Parnaíba', uf: 'SP', oneWayKm: 305, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Osasco', uf: 'SP', oneWayKm: 316, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Carapicuíba', uf: 'SP', oneWayKm: 314, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Cotia', uf: 'SP', oneWayKm: 318, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Embu das Artes', uf: 'SP', oneWayKm: 328, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Taboão da Serra', uf: 'SP', oneWayKm: 326, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Guarulhos', uf: 'SP', oneWayKm: 348, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Itaquaquecetuba', uf: 'SP', oneWayKm: 365, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Suzano', uf: 'SP', oneWayKm: 374, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Mogi das Cruzes', uf: 'SP', oneWayKm: 385, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Santo André', uf: 'SP', oneWayKm: 352, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'São Bernardo do Campo', uf: 'SP', oneWayKm: 354, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'São Caetano do Sul', uf: 'SP', oneWayKm: 348, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Diadema', uf: 'SP', oneWayKm: 346, zone: 'GRANDE_SP_MARGINAIS' },
    { city: 'Mauá', uf: 'SP', oneWayKm: 362, zone: 'GRANDE_SP_MARGINAIS' },
    // Vale do Paraíba & Litoral SP
    { city: 'Jacareí', uf: 'SP', oneWayKm: 405, zone: 'OTHER' },
    { city: 'São José dos Campos', uf: 'SP', oneWayKm: 418, zone: 'OTHER' },
    { city: 'Taubaté', uf: 'SP', oneWayKm: 458, zone: 'OTHER' },
    { city: 'Pindamonhangaba', uf: 'SP', oneWayKm: 472, zone: 'OTHER' },
    { city: 'Guaratinguetá', uf: 'SP', oneWayKm: 498, zone: 'OTHER' },
    { city: 'Santos', uf: 'SP', oneWayKm: 408, zone: 'OTHER' },
    { city: 'Cubatão', uf: 'SP', oneWayKm: 394, zone: 'OTHER' },
    { city: 'Guarujá', uf: 'SP', oneWayKm: 425, zone: 'OTHER' },
    // Outros Estados (PR, SC, RS, MG, RJ, MS, GO, DF)
    { city: 'Londrina', uf: 'PR', oneWayKm: 295, zone: 'OTHER' },
    { city: 'Cambé', uf: 'PR', oneWayKm: 305, zone: 'OTHER' },
    { city: 'Arapongas', uf: 'PR', oneWayKm: 332, zone: 'OTHER' },
    { city: 'Apucarana', uf: 'PR', oneWayKm: 348, zone: 'OTHER' },
    { city: 'Maringá', uf: 'PR', oneWayKm: 388, zone: 'OTHER' },
    { city: 'Cascavel', uf: 'PR', oneWayKm: 655, zone: 'OTHER' },
    { city: 'Ponta Grossa', uf: 'PR', oneWayKm: 465, zone: 'OTHER' },
    { city: 'São José dos Pinhais', uf: 'PR', oneWayKm: 535, zone: 'OTHER' },
    { city: 'Curitiba', uf: 'PR', oneWayKm: 525, zone: 'OTHER' },
    { city: 'Joinville', uf: 'SC', oneWayKm: 655, zone: 'OTHER' },
    { city: 'Itajaí', uf: 'SC', oneWayKm: 735, zone: 'OTHER' },
    { city: 'Blumenau', uf: 'SC', oneWayKm: 745, zone: 'OTHER' },
    { city: 'Chapecó', uf: 'SC', oneWayKm: 885, zone: 'OTHER' },
    { city: 'Florianópolis', uf: 'SC', oneWayKm: 825, zone: 'OTHER' },
    { city: 'Caxias do Sul', uf: 'RS', oneWayKm: 1110, zone: 'OTHER' },
    { city: 'Porto Alegre', uf: 'RS', oneWayKm: 1210, zone: 'OTHER' },
    { city: 'Extrema', uf: 'MG', oneWayKm: 375, zone: 'OTHER' },
    { city: 'Pouso Alegre', uf: 'MG', oneWayKm: 445, zone: 'OTHER' },
    { city: 'Varginha', uf: 'MG', oneWayKm: 525, zone: 'OTHER' },
    { city: 'Poços de Caldas', uf: 'MG', oneWayKm: 345, zone: 'OTHER' },
    { city: 'Uberaba', uf: 'MG', oneWayKm: 375, zone: 'OTHER' },
    { city: 'Uberlândia', uf: 'MG', oneWayKm: 480, zone: 'OTHER' },
    { city: 'Contagem', uf: 'MG', oneWayKm: 735, zone: 'OTHER' },
    { city: 'Belo Horizonte', uf: 'MG', oneWayKm: 745, zone: 'OTHER' },
    { city: 'Juiz de Fora', uf: 'MG', oneWayKm: 790, zone: 'OTHER' },
    { city: 'Resende', uf: 'RJ', oneWayKm: 605, zone: 'OTHER' },
    { city: 'Volta Redonda', uf: 'RJ', oneWayKm: 645, zone: 'OTHER' },
    { city: 'Rio de Janeiro', uf: 'RJ', oneWayKm: 755, zone: 'OTHER' },
    { city: 'Três Lagoas', uf: 'MS', oneWayKm: 342, zone: 'OTHER' },
    { city: 'Dourados', uf: 'MS', oneWayKm: 665, zone: 'OTHER' },
    { city: 'Campo Grande', uf: 'MS', oneWayKm: 685, zone: 'OTHER' },
    { city: 'Rio Verde', uf: 'GO', oneWayKm: 685, zone: 'OTHER' },
    { city: 'Goiânia', uf: 'GO', oneWayKm: 695, zone: 'OTHER' },
    { city: 'Anápolis', uf: 'GO', oneWayKm: 745, zone: 'OTHER' },
    { city: 'Brasília', uf: 'DF', oneWayKm: 895, zone: 'OTHER' }
];

const KNOWN_CITY_MAP = new Map();
for (const entry of KNOWN_CITIES_FROM_BAURU) {
    const label = `${entry.city} - ${entry.uf}`;
    const k1 = normalizeCityKey(entry.city);
    const k2 = `${k1} ${entry.uf.toLowerCase()}`;
    if (!KNOWN_CITY_MAP.has(k1)) KNOWN_CITY_MAP.set(k1, Object.assign({ label }, entry));
    KNOWN_CITY_MAP.set(k2, Object.assign({ label }, entry));
}

function classifySpZone(cityInput) {
    const raw = String(cityInput || '').trim();
    if (!raw) return 'OTHER';
    const uf = extractUf(raw);
    const key = normalizeCityKey(raw);
    const known = KNOWN_CITY_MAP.get(`${key} ${uf.toLowerCase()}`) || KNOWN_CITY_MAP.get(key);
    if (known) return known.zone;
    if (uf === 'SP') {
        if (key === 'sao paulo' || key === 'sp' || key === 'sp capital' || key === 'capital' || key === 'sao paulo capital') {
            return 'SP_CAPITAL';
        }
        if (/\b(sao paulo)\b/.test(key) && !/sao paulo d|morro de sao paulo/.test(key)) {
            return 'SP_CAPITAL';
        }
        if (/^(guarulhos|osasco|barueri|alphaville|santana de parnaiba|santo andre|sao bernardo|sao caetano|diadema|maua|cotia|taboao da serra|embu)/.test(key)) {
            return 'GRANDE_SP_MARGINAIS';
        }
    }
    return 'OTHER';
}

function lookupKnownCity(cityInput) {
    const raw = String(cityInput || '').trim();
    if (!raw) return null;
    const uf = extractUf(raw);
    const key = normalizeCityKey(raw);
    if (key === 'sp' || key === 'sp capital' || key === 'sao paulo capital') {
        return KNOWN_CITY_MAP.get('sao paulo sp');
    }
    if (key === 'alphaville') {
        return KNOWN_CITY_MAP.get('alphaville barueri sp');
    }
    return KNOWN_CITY_MAP.get(`${key} ${uf.toLowerCase()}`) || KNOWN_CITY_MAP.get(key) || null;
}

function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const toRad = d => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Resolve distância rodoviária real Bauru -> Cidade/UF (Dicionário -> Cache SQLite -> Nominatim + OSRM)
async function resolveCityDistanceFromBauru(cityInput, opts = {}) {
    const raw = String(cityInput || '').trim();
    if (!raw) {
        return { ok: false, error: 'Informe a cidade de destino.' };
    }

    const known = lookupKnownCity(raw);
    if (known) {
        return {
            ok: true,
            cityLabel: known.label,
            city: known.city,
            uf: known.uf,
            oneWayKm: known.oneWayKm,
            zone: known.zone,
            isLocalBauru: known.zone === 'LOCAL_BAURU',
            source: 'TABELA_RODOVIARIA'
        };
    }

    const uf = extractUf(raw);
    const cleanCityName = raw.replace(/\s*[-/,]\s*[A-Za-z]{2}\s*$/, '').trim();
    const cacheKey = `${normalizeCityKey(cleanCityName)}_${uf.toLowerCase()}`;
    const fGet = opts.fGet;
    const fRun = opts.fRun;

    if (typeof fGet === 'function') {
        const cached = await fGet('SELECT * FROM fleet_city_routes_cache WHERE city_key = ?', [cacheKey]).catch(() => null);
        if (cached && cached.one_way_km > 0) {
            const zone = classifySpZone(cached.city_label);
            return {
                ok: true,
                cityLabel: cached.city_label,
                city: cleanCityName,
                uf,
                oneWayKm: cached.one_way_km,
                zone,
                isLocalBauru: cached.one_way_km < 25,
                source: cached.source || 'CACHE_ROTA'
            };
        }
    }

    const yardLat = parseFloat(opts.yardLat) || -22.294450;
    const yardLng = parseFloat(opts.yardLng) || -49.108550;

    // Geocodificar cidade no Brasil via OpenStreetMap Nominatim + rota rodoviária real OSRM
    try {
        const q = `${cleanCityName}, ${uf}, Brasil`;
        const geoResp = await fetch(
            `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=br&q=${encodeURIComponent(q)}`,
            {
                headers: { 'User-Agent': 'TecfagMRP-Frota/1.0 (contato@tecfag.com.br)' },
                signal: AbortSignal.timeout(4500)
            }
        );
        if (geoResp.ok) {
            const geoArr = await geoResp.json();
            if (Array.isArray(geoArr) && geoArr.length > 0) {
                const destLat = parseFloat(geoArr[0].lat);
                const destLng = parseFloat(geoArr[0].lon);
                if (!isNaN(destLat) && !isNaN(destLng)) {
                    let oneWayKm = null;
                    let source = 'GEODESIC_EST';
                    try {
                        const osrmResp = await fetch(
                            `https://router.project-osrm.org/route/v1/driving/${yardLng},${yardLat};${destLng},${destLat}?overview=false`,
                            { signal: AbortSignal.timeout(4500) }
                        );
                        if (osrmResp.ok) {
                            const osrmJson = await osrmResp.json();
                            if (osrmJson.routes && osrmJson.routes[0] && osrmJson.routes[0].distance) {
                                oneWayKm = Math.max(5, Math.round(osrmJson.routes[0].distance / 1000));
                                source = 'OSRM_RODOVIA';
                            }
                        }
                    } catch (e) {}

                    if (!oneWayKm) {
                        const airKm = haversineKm(yardLat, yardLng, destLat, destLng);
                        oneWayKm = Math.max(8, Math.round(airKm * 1.24));
                    }

                    const displayLabel = `${cleanCityName} - ${uf}`;
                    if (typeof fRun === 'function') {
                        await fRun(
                            `INSERT OR REPLACE INTO fleet_city_routes_cache (city_key, city_label, lat, lng, one_way_km, source, updated_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?)`,
                            [cacheKey, displayLabel, destLat, destLng, oneWayKm, source, new Date().toISOString()]
                        ).catch(() => {});
                    }

                    const zone = classifySpZone(displayLabel);
                    return {
                        ok: true,
                        cityLabel: displayLabel,
                        city: cleanCityName,
                        uf,
                        oneWayKm,
                        zone,
                        isLocalBauru: oneWayKm < 25,
                        source
                    };
                }
            }
        }
    } catch (e) {}

    return {
        ok: false,
        error: `Não localizamos automaticamente a cidade "${raw}". Selecione ou digite no formato "Cidade - UF" (ex: Campinas - SP).`
    };
}

// Converte timestamp ISO para componentes de data/hora no fuso de Brasília (UTC-3)
function toBrtParts(isoOrMs) {
    const ms = typeof isoOrMs === 'number' ? isoOrMs : new Date(isoOrMs).getTime();
    if (isNaN(ms)) return null;
    const d = new Date(ms + BRT_OFFSET_MS);
    return {
        ms,
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
        weekday: d.getUTCDay(), // 0=Dom, 1=Seg, ..., 6=Sab
        hour: d.getUTCHours(),
        minute: d.getUTCMinutes(),
        hourDecimal: d.getUTCHours() + d.getUTCMinutes() / 60,
        ymd: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
    };
}

const WEEKDAY_NAMES_PT = {
    0: 'Domingo',
    1: 'Segunda-feira',
    2: 'Terça-feira',
    3: 'Quarta-feira',
    4: 'Quinta-feira',
    5: 'Sexta-feira',
    6: 'Sábado'
};

function getPlateRodizioInfo(plate) {
    const clean = String(plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const m = clean.match(/(\d)$/);
    if (!m) return null;
    const lastDigit = m[1];
    const map = {
        '1': { weekday: 1, weekdayName: 'Segunda-feira', pair: '1 e 2' },
        '2': { weekday: 1, weekdayName: 'Segunda-feira', pair: '1 e 2' },
        '3': { weekday: 2, weekdayName: 'Terça-feira', pair: '3 e 4' },
        '4': { weekday: 2, weekdayName: 'Terça-feira', pair: '3 e 4' },
        '5': { weekday: 3, weekdayName: 'Quarta-feira', pair: '5 e 6' },
        '6': { weekday: 3, weekdayName: 'Quarta-feira', pair: '5 e 6' },
        '7': { weekday: 4, weekdayName: 'Quinta-feira', pair: '7 e 8' },
        '8': { weekday: 4, weekdayName: 'Quinta-feira', pair: '7 e 8' },
        '9': { weekday: 5, weekdayName: 'Sexta-feira', pair: '9 e 0' },
        '0': { weekday: 5, weekdayName: 'Sexta-feira', pair: '9 e 0' }
    };
    return Object.assign({ lastDigit, plate: clean }, map[lastDigit]);
}

// Avalia Rodízio Municipal de São Paulo (07h–10h e 17h–20h no Centro Expandido / Marginais)
function evaluateSpRodizio(plate, cityInput, startIso, endIso) {
    const rod = getPlateRodizioInfo(plate);
    const zone = classifySpZone(cityInput);
    if (!rod || (zone !== 'SP_CAPITAL' && zone !== 'GRANDE_SP_MARGINAIS')) {
        return { restricted: false, blocked: false, warning: false, zone, rodizioInfo: rod };
    }

    const pStart = toBrtParts(startIso);
    const pEnd = toBrtParts(endIso);
    if (!pStart || !pEnd || pEnd.ms <= pStart.ms) {
        return { restricted: false, blocked: false, warning: false, zone, rodizioInfo: rod };
    }

    // Iterar cada dia civil da viagem em horário de Brasília
    const startMidnightUtc = Date.UTC(pStart.year, pStart.month - 1, pStart.day);
    const endMidnightUtc = Date.UTC(pEnd.year, pEnd.month - 1, pEnd.day);
    const maxDays = Math.min(30, Math.round((endMidnightUtc - startMidnightUtc) / 86400000) + 1);

    for (let i = 0; i < maxDays; i++) {
        const dayUtc = new Date(startMidnightUtc + i * 86400000);
        const weekday = dayUtc.getUTCDay();
        if (weekday !== rod.weekday) continue;

        const dayYmd = `${dayUtc.getUTCFullYear()}-${String(dayUtc.getUTCMonth() + 1).padStart(2, '0')}-${String(dayUtc.getUTCDate()).padStart(2, '0')}`;
        const dayStartHr = dayYmd === pStart.ymd ? pStart.hourDecimal : 0;
        const dayEndHr = dayYmd === pEnd.ymd ? pEnd.hourDecimal : 24;

        // Saindo de Bauru (~4h até SP) ou permanecendo em SP entre 05h30 e 20h15 atinge as janelas 07h-10h / 17h-20h
        const touchesDaytimeWindow = dayEndHr >= 6.5 && dayStartHr <= 20.25;
        if (touchesDaytimeWindow) {
            const brDate = dayYmd.split('-').reverse().join('/');
            if (zone === 'SP_CAPITAL') {
                return {
                    restricted: true,
                    blocked: true,
                    warning: false,
                    zone,
                    plate: rod.plate,
                    lastDigit: rod.lastDigit,
                    weekday: rod.weekday,
                    weekdayName: rod.weekdayName,
                    dateBr: brDate,
                    message: `🚫 RODÍZIO EM SÃO PAULO (${rod.weekdayName}, ${brDate}): A placa ${rod.plate} (final ${rod.lastDigit}) é proibida de circular em SP das 07h–10h e das 17h–20h. Escolha outro veículo livre do rodízio!`
                };
            }
            return {
                restricted: true,
                blocked: false,
                warning: true,
                zone,
                plate: rod.plate,
                lastDigit: rod.lastDigit,
                weekday: rod.weekday,
                weekdayName: rod.weekdayName,
                dateBr: brDate,
                message: `⚠️ Atenção Rodízio SP (${rod.weekdayName}, ${brDate}): Placa final ${rod.lastDigit} não pode trafegar nas Marginais Tietê/Pinheiros das 07h–10h e 17h–20h (utilize o Rodoanel).`
            };
        }
    }

    return { restricted: false, blocked: false, warning: false, zone, rodizioInfo: rod };
}

// Capacidade oficial de fábrica do tanque de cada veículo da frota Tecfag (em litros)
const VEHICLE_TANK_LITERS_BY_PLATE = {
    UPC3J60: 38, // Renault Kwid
    UPT3A27: 38, // Renault Kwid
    TKQ9C96: 55, // VW Saveiro
    AWN9J36: 70, // Peugeot 406
    QPW3F45: 80, // Fiat Ducato Van
    STC0C51: 44  // Chevrolet Montana
};

function resolveVehicleTankLiters(opts = {}) {
    const explicit = parseFloat(opts.vehicleTankLiters);
    if (!isNaN(explicit) && explicit >= 20) return explicit;
    const cleanPlate = String(opts.vehiclePlate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (cleanPlate && VEHICLE_TANK_LITERS_BY_PLATE[cleanPlate]) {
        return VEHICLE_TANK_LITERS_BY_PLATE[cleanPlate];
    }
    const isDiesel = String(opts.vehicleFuelType || '').toUpperCase() === 'DIESEL';
    return isDiesel ? 80 : 44;
}

// Calcula o teto oficial de Combustível (apenas reposição de estrada acima do tanque cheio da sede) + Alimentação
function calculateTravelAdvanceQuote(params) {
    const {
        oneWayKm = 0,
        isLocalBauru = false,
        actualDistanceKm = null, // Preenchido na auditoria pós-viagem com o KM real do odômetro
        startIso,
        endIso,
        vehicleFuelType = 'FLEX',
        vehiclePlate = '',
        vehicleTankLiters = null,
        occupantsCount = 1,
        needFuelCash = true,
        extraRequestedBrl = 0,
        settings = {}
    } = params;

    const gasPrice = parseFloat(settings.fuel_price_gasoline_brl) || 6.35;
    const dieselPrice = parseFloat(settings.fuel_price_diesel_brl) || 7.18;
    const kmlFlex = parseFloat(settings.fuel_km_per_liter_flex) || 12;
    const kmlDiesel = parseFloat(settings.fuel_km_per_liter_diesel) || 9.5;
    const urbanMarginPct = parseFloat(settings.urban_margin_pct ?? 10);
    const lunchUnit = parseFloat(settings.meal_lunch_brl ?? 50);
    const snackUnit = parseFloat(settings.meal_snack_brl ?? 30);
    const dinnerUnit = parseFloat(settings.meal_dinner_brl ?? 50);
    const hqTankDeductionEnabled = String(settings.hq_tank_deduction_enabled ?? '1') !== '0';
    const tankSafetyReservePct = Math.min(40, Math.max(5, parseFloat(settings.tank_safety_reserve_pct ?? 18)));

    const pax = Math.max(1, Math.min(7, parseInt(occupantsCount) || 1));
    const roundTripKm = round2(oneWayKm * 2);
    const estimatedTotalKm = isLocalBauru
        ? roundTripKm
        : Math.round(roundTripKm * (1 + urbanMarginPct / 100));

    const effectiveKm = (actualDistanceKm !== null && actualDistanceKm !== undefined && !isNaN(actualDistanceKm))
        ? Math.max(0, Number(actualDistanceKm))
        : estimatedTotalKm;

    const isDiesel = String(vehicleFuelType || '').toUpperCase() === 'DIESEL';
    const kmPerLiter = isDiesel ? kmlDiesel : kmlFlex;
    const fuelPricePerLiter = isDiesel ? dieselPrice : gasPrice;

    // Regra Oficial Sede Bauru:
    // Todo veículo sai de Bauru com o TANQUE CHEIO e, na chegada de volta a Bauru, completa o tanque
    // no posto conveniado onde a Tecfag tem conta ("assina a notinha").
    // Portanto, o motorista só precisa de PIX p/ combustível na estrada quando a viagem excede a autonomia segura de 1 tanque!
    const tankCapacityLiters = resolveVehicleTankLiters({ vehicleTankLiters, vehiclePlate, vehicleFuelType });
    const hqUsableTankLiters = hqTankDeductionEnabled
        ? round2(tankCapacityLiters * (1 - tankSafetyReservePct / 100))
        : 0;
    const hqTankRangeKm = hqTankDeductionEnabled
        ? Math.round(hqUsableTankLiters * kmPerLiter)
        : 0;

    const totalTripFuelLiters = round2(effectiveKm / kmPerLiter);
    const roadReplenishKm = Math.max(0, round2(effectiveKm - hqTankRangeKm));
    const fuelLitersEst = round2(roadReplenishKm / kmPerLiter); // Litros de reposição na estrada (pagos c/ PIX)
    const hqStationNotinhaLiters = round2(Math.max(0, totalTripFuelLiters - fuelLitersEst)); // Litros cobertos pelo posto conveniado da sede
    const fullFuelBrl = round2(fuelLitersEst * fuelPricePerLiter);
    const calcFuelBrl = needFuelCash === false ? 0 : fullFuelBrl;

    let lunchDays = 0;
    let snackDays = 0;
    let dinnerDays = 0;
    const dayBreakdown = [];

    const pStart = toBrtParts(startIso);
    const pEnd = toBrtParts(endIso);

    if (!isLocalBauru && pStart && pEnd && pEnd.ms > pStart.ms) {
        const startMidnightUtc = Date.UTC(pStart.year, pStart.month - 1, pStart.day);
        const endMidnightUtc = Date.UTC(pEnd.year, pEnd.month - 1, pEnd.day);
        const totalDays = Math.min(30, Math.round((endMidnightUtc - startMidnightUtc) / 86400000) + 1);

        for (let i = 0; i < totalDays; i++) {
            const dayUtc = new Date(startMidnightUtc + i * 86400000);
            const dayYmd = `${dayUtc.getUTCFullYear()}-${String(dayUtc.getUTCMonth() + 1).padStart(2, '0')}-${String(dayUtc.getUTCDate()).padStart(2, '0')}`;
            const dayStartHr = dayYmd === pStart.ymd ? pStart.hourDecimal : 0;
            const dayEndHr = dayYmd === pEnd.ymd ? pEnd.hourDecimal : 24;

            // Regras Tecfag:
            // - Café da manhã: R$ 0 (saída Bauru = casa; pernoite = incluso no hotel)
            // - Almoço (R$ 50): viagem ativa cruzando o horário de almoço (saiu até 13h00 e volta após 12h30)
            // - Café da tarde (R$ 30): viagem ativa à tarde (saiu até 16h30 e volta após 16h00)
            // - Jantar (R$ 50): somente se retorno naquele dia passar das 19h30 (ou dia com pernoite fora)
            const hasLunch = dayStartHr <= 13.0 && dayEndHr >= 12.5;
            const hasSnack = dayStartHr <= 16.5 && dayEndHr >= 16.0;
            const hasDinner = dayStartHr <= 20.5 && dayEndHr >= 19.5;

            if (hasLunch) lunchDays++;
            if (hasSnack) snackDays++;
            if (hasDinner) dinnerDays++;

            dayBreakdown.push({
                date: dayYmd,
                dateBr: dayYmd.split('-').reverse().join('/'),
                weekdayName: WEEKDAY_NAMES_PT[dayUtc.getUTCDay()],
                hasLunch,
                hasSnack,
                hasDinner
            });
        }
    }

    const perPersonMealsBrl = round2(lunchDays * lunchUnit + snackDays * snackUnit + dinnerDays * dinnerUnit);
    const calcMealsBrl = round2(perPersonMealsBrl * pax);
    const calculatedCeilingBrl = round2(calcFuelBrl + calcMealsBrl);
    const extraBrl = Math.max(0, round2(parseFloat(extraRequestedBrl) || 0));
    const totalRequestedBrl = round2(calculatedCeilingBrl + extraBrl);

    return {
        occupantsCount: pax,
        oneWayKm,
        roundTripKm,
        urbanMarginPct: isLocalBauru ? 0 : urbanMarginPct,
        estimatedTotalKm,
        effectiveKm,
        isLocalBauru,
        fuelTypeUsed: isDiesel ? 'DIESEL' : 'GASOLINA',
        kmPerLiter,
        fuelPricePerLiter,
        tankCapacityLiters,
        tankSafetyReservePct,
        hqTankDeductionEnabled,
        hqUsableTankLiters,
        hqTankRangeKm,
        totalTripFuelLiters,
        hqStationNotinhaLiters,
        roadReplenishKm,
        fuelLitersEst,
        fullFuelBrl,
        needFuelCash: needFuelCash !== false,
        calcFuelBrl,
        lunchCount: lunchDays,
        snackCount: snackDays,
        dinnerCount: dinnerDays,
        mealLunchUnitBrl: lunchUnit,
        mealSnackUnitBrl: snackUnit,
        mealDinnerUnitBrl: dinnerUnit,
        perPersonMealsBrl,
        calcMealsBrl,
        calculatedCeilingBrl,
        extraRequestedBrl: extraBrl,
        totalRequestedBrl,
        dayBreakdown
    };
}

// Calcula horas úteis decorridas (Seg–Sex em UTC-3, ignorando Sábado e Domingo) para a Trava de 48h
function businessHoursElapsed(sinceIso, nowIso) {
    if (!sinceIso) return 0;
    const startMs = new Date(sinceIso).getTime();
    const endMs = nowIso ? new Date(nowIso).getTime() : Date.now();
    if (isNaN(startMs) || isNaN(endMs) || endMs <= startMs) return 0;

    // Passo de 30 minutos para precisão exata pulando Sábado (6) e Domingo (0)
    const stepMs = 30 * 60 * 1000;
    let bizMs = 0;
    for (let t = startMs; t < endMs; t += stepMs) {
        const chunk = Math.min(stepMs, endMs - t);
        const brt = new Date(t + BRT_OFFSET_MS);
        const wd = brt.getUTCDay();
        if (wd >= 1 && wd <= 5) {
            bizMs += chunk;
        }
    }
    return round2(bizMs / (60 * 60 * 1000));
}

module.exports = {
    KNOWN_CITIES_FROM_BAURU,
    VEHICLE_TANK_LITERS_BY_PLATE,
    resolveVehicleTankLiters,
    normalizeCityKey,
    extractUf,
    classifySpZone,
    resolveCityDistanceFromBauru,
    getPlateRodizioInfo,
    evaluateSpRodizio,
    calculateTravelAdvanceQuote,
    businessHoursElapsed,
    round2
};
