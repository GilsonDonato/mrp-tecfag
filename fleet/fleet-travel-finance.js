'use strict';

// ============================================================================
// MOTOR DE CÁLCULO DE VIAGENS, MÚLTIPLAS PARADAS (ITINERÁRIO ÓTIMO OSRM/TSP),
// RODÍZIO MUNICIPAL DE SP, TANQUE CHEIO DA SEDE & AUDITORIA 48H ÚTEIS
// Tecfag & Valem — Integrado ao Módulo de Frota (/reservar, /motorista, /frota)
// ============================================================================

const BRT_OFFSET_MS = -3 * 60 * 60 * 1000; // Horário de Brasília (UTC-3 fixo no servidor Render)
const BAURU_HQ_DEFAULT = {
    label: 'Bauru (Sede Tecfag)',
    address: 'Rua Léo Greatti Neto, 1-130, Bauru - SP',
    lat: -22.29445,
    lng: -49.10855
};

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

// Distâncias rodoviárias reais (somente IDA em km) e coordenadas geográficas oficiais
// saindo da Matriz Tecfag em Bauru/SP (permite cálculo instantâneo de múltiplas paradas!)
const KNOWN_CITIES_FROM_BAURU = [
    { city: 'Bauru', uf: 'SP', oneWayKm: 12, zone: 'LOCAL_BAURU', lat: -22.3145, lng: -49.0587 },
    { city: 'Agudos', uf: 'SP', oneWayKm: 20, zone: 'OTHER', lat: -22.4694, lng: -48.9863 },
    { city: 'Piratininga', uf: 'SP', oneWayKm: 18, zone: 'OTHER', lat: -22.4136, lng: -49.1353 },
    { city: 'Pederneiras', uf: 'SP', oneWayKm: 32, zone: 'OTHER', lat: -22.3517, lng: -48.7750 },
    { city: 'Duartina', uf: 'SP', oneWayKm: 40, zone: 'OTHER', lat: -22.4147, lng: -49.4039 },
    { city: 'Lençóis Paulista', uf: 'SP', oneWayKm: 45, zone: 'OTHER', lat: -22.5986, lng: -48.8003 },
    { city: 'Macatuba', uf: 'SP', oneWayKm: 50, zone: 'OTHER', lat: -22.5022, lng: -48.7114 },
    { city: 'Jaú', uf: 'SP', oneWayKm: 54, zone: 'OTHER', lat: -22.2964, lng: -48.5578 },
    { city: 'Barra Bonita', uf: 'SP', oneWayKm: 72, zone: 'OTHER', lat: -22.4947, lng: -48.5581 },
    { city: 'Igaraçu do Tietê', uf: 'SP', oneWayKm: 73, zone: 'OTHER', lat: -22.5092, lng: -48.5578 },
    { city: 'Bariri', uf: 'SP', oneWayKm: 64, zone: 'OTHER', lat: -22.0744, lng: -48.7403 },
    { city: 'Ibitinga', uf: 'SP', oneWayKm: 92, zone: 'OTHER', lat: -21.7578, lng: -48.8292 },
    { city: 'Botucatu', uf: 'SP', oneWayKm: 94, zone: 'OTHER', lat: -22.8858, lng: -48.4450 },
    { city: 'São Manuel', uf: 'SP', oneWayKm: 74, zone: 'OTHER', lat: -22.7311, lng: -48.5706 },
    { city: 'Garça', uf: 'SP', oneWayKm: 74, zone: 'OTHER', lat: -22.2106, lng: -49.6561 },
    { city: 'Marília', uf: 'SP', oneWayKm: 106, zone: 'OTHER', lat: -22.2139, lng: -49.9458 },
    { city: 'Lins', uf: 'SP', oneWayKm: 108, zone: 'OTHER', lat: -21.6786, lng: -49.7425 },
    { city: 'Promissão', uf: 'SP', oneWayKm: 122, zone: 'OTHER', lat: -21.5369, lng: -49.8583 },
    { city: 'Avaré', uf: 'SP', oneWayKm: 122, zone: 'OTHER', lat: -23.0986, lng: -48.9258 },
    { city: 'Santa Cruz do Rio Pardo', uf: 'SP', oneWayKm: 112, zone: 'OTHER', lat: -22.8989, lng: -49.6325 },
    { city: 'Ourinhos', uf: 'SP', oneWayKm: 126, zone: 'OTHER', lat: -22.9789, lng: -49.8706 },
    { city: 'Assis', uf: 'SP', oneWayKm: 182, zone: 'OTHER', lat: -22.6617, lng: -50.4122 },
    { city: 'Tupã', uf: 'SP', oneWayKm: 180, zone: 'OTHER', lat: -21.9347, lng: -50.5136 },
    { city: 'Penápolis', uf: 'SP', oneWayKm: 170, zone: 'OTHER', lat: -21.4197, lng: -50.0775 },
    { city: 'Birigui', uf: 'SP', oneWayKm: 208, zone: 'OTHER', lat: -21.2886, lng: -50.3400 },
    { city: 'Araçatuba', uf: 'SP', oneWayKm: 222, zone: 'OTHER', lat: -21.2089, lng: -50.4328 },
    { city: 'Presidente Prudente', uf: 'SP', oneWayKm: 282, zone: 'OTHER', lat: -22.1256, lng: -51.3889 },
    { city: 'Araraquara', uf: 'SP', oneWayKm: 132, zone: 'OTHER', lat: -21.7944, lng: -48.1756 },
    { city: 'Matão', uf: 'SP', oneWayKm: 146, zone: 'OTHER', lat: -21.6033, lng: -48.3658 },
    { city: 'São Carlos', uf: 'SP', oneWayKm: 154, zone: 'OTHER', lat: -22.0175, lng: -47.8908 },
    { city: 'Jaboticabal', uf: 'SP', oneWayKm: 188, zone: 'OTHER', lat: -21.2547, lng: -48.3222 },
    { city: 'Bebedouro', uf: 'SP', oneWayKm: 224, zone: 'OTHER', lat: -20.9494, lng: -48.4792 },
    { city: 'Barretos', uf: 'SP', oneWayKm: 264, zone: 'OTHER', lat: -20.5572, lng: -48.5678 },
    { city: 'Catanduva', uf: 'SP', oneWayKm: 172, zone: 'OTHER', lat: -21.1378, lng: -48.9728 },
    { city: 'Novo Horizonte', uf: 'SP', oneWayKm: 132, zone: 'OTHER', lat: -21.4681, lng: -49.2208 },
    { city: 'São José do Rio Preto', uf: 'SP', oneWayKm: 224, zone: 'OTHER', lat: -20.8197, lng: -49.3794 },
    { city: 'Votuporanga', uf: 'SP', oneWayKm: 308, zone: 'OTHER', lat: -20.4228, lng: -49.9728 },
    { city: 'Fernandópolis', uf: 'SP', oneWayKm: 338, zone: 'OTHER', lat: -20.2839, lng: -50.2464 },
    { city: 'Ribeirão Preto', uf: 'SP', oneWayKm: 218, zone: 'OTHER', lat: -21.1775, lng: -47.8103 },
    { city: 'Sertãozinho', uf: 'SP', oneWayKm: 212, zone: 'OTHER', lat: -21.1378, lng: -47.9903 },
    { city: 'Franca', uf: 'SP', oneWayKm: 305, zone: 'OTHER', lat: -20.5386, lng: -47.4008 },
    { city: 'Piracicaba', uf: 'SP', oneWayKm: 186, zone: 'OTHER', lat: -22.7253, lng: -47.6492 },
    { city: 'Rio Claro', uf: 'SP', oneWayKm: 198, zone: 'OTHER', lat: -22.4114, lng: -47.5614 },
    { city: 'Araras', uf: 'SP', oneWayKm: 222, zone: 'OTHER', lat: -22.3569, lng: -47.3842 },
    { city: 'Leme', uf: 'SP', oneWayKm: 232, zone: 'OTHER', lat: -22.1856, lng: -47.3903 },
    { city: 'Pirassununga', uf: 'SP', oneWayKm: 252, zone: 'OTHER', lat: -21.9961, lng: -47.4258 },
    { city: 'Limeira', uf: 'SP', oneWayKm: 215, zone: 'OTHER', lat: -22.5647, lng: -47.4017 },
    { city: 'Americana', uf: 'SP', oneWayKm: 225, zone: 'OTHER', lat: -22.7392, lng: -47.3314 },
    { city: "Santa Bárbara d'Oeste", uf: 'SP', oneWayKm: 218, zone: 'OTHER', lat: -22.7539, lng: -47.4136 },
    { city: 'Sumaré', uf: 'SP', oneWayKm: 238, zone: 'OTHER', lat: -22.8219, lng: -47.2669 },
    { city: 'Hortolândia', uf: 'SP', oneWayKm: 242, zone: 'OTHER', lat: -22.8583, lng: -47.2200 },
    { city: 'Paulínia', uf: 'SP', oneWayKm: 262, zone: 'OTHER', lat: -22.7611, lng: -47.1542 },
    { city: 'Campinas', uf: 'SP', oneWayKm: 255, zone: 'OTHER', lat: -22.9056, lng: -47.0608 },
    { city: 'Valinhos', uf: 'SP', oneWayKm: 265, zone: 'OTHER', lat: -22.9706, lng: -46.9958 },
    { city: 'Vinhedo', uf: 'SP', oneWayKm: 272, zone: 'OTHER', lat: -23.0297, lng: -46.9753 },
    { city: 'Louveira', uf: 'SP', oneWayKm: 278, zone: 'OTHER', lat: -23.0864, lng: -46.9506 },
    { city: 'Jundiaí', uf: 'SP', oneWayKm: 286, zone: 'OTHER', lat: -23.1858, lng: -46.8978 },
    { city: 'Itupeva', uf: 'SP', oneWayKm: 278, zone: 'OTHER', lat: -23.1531, lng: -47.0578 },
    { city: 'Atibaia', uf: 'SP', oneWayKm: 325, zone: 'OTHER', lat: -23.1169, lng: -46.5503 },
    { city: 'Bragança Paulista', uf: 'SP', oneWayKm: 342, zone: 'OTHER', lat: -22.9519, lng: -46.5419 },
    { city: 'Mogi Guaçu', uf: 'SP', oneWayKm: 295, zone: 'OTHER', lat: -22.3719, lng: -46.9422 },
    { city: 'Mogi Mirim', uf: 'SP', oneWayKm: 288, zone: 'OTHER', lat: -22.4319, lng: -46.9578 },
    { city: 'Tatuí', uf: 'SP', oneWayKm: 205, zone: 'OTHER', lat: -23.3556, lng: -47.8569 },
    { city: 'Itapetininga', uf: 'SP', oneWayKm: 218, zone: 'OTHER', lat: -23.5917, lng: -48.0531 },
    { city: 'Porto Feliz', uf: 'SP', oneWayKm: 225, zone: 'OTHER', lat: -23.2147, lng: -47.5239 },
    { city: 'Itu', uf: 'SP', oneWayKm: 235, zone: 'OTHER', lat: -23.2642, lng: -47.2992 },
    { city: 'Salto', uf: 'SP', oneWayKm: 240, zone: 'OTHER', lat: -23.2008, lng: -47.2869 },
    { city: 'Indaiatuba', uf: 'SP', oneWayKm: 252, zone: 'OTHER', lat: -23.0903, lng: -47.2181 },
    { city: 'Sorocaba', uf: 'SP', oneWayKm: 244, zone: 'OTHER', lat: -23.5017, lng: -47.4581 },
    { city: 'Votorantim', uf: 'SP', oneWayKm: 248, zone: 'OTHER', lat: -23.5467, lng: -47.4378 },
    { city: 'São Roque', uf: 'SP', oneWayKm: 282, zone: 'OTHER', lat: -23.5292, lng: -47.1353 },
    // Capital e Grande São Paulo (Regras de Rodízio Municipal SP)
    { city: 'São Paulo', uf: 'SP', oneWayKm: 330, zone: 'SP_CAPITAL', lat: -23.5505, lng: -46.6333 },
    { city: 'Barueri', uf: 'SP', oneWayKm: 308, zone: 'GRANDE_SP_MARGINAIS', lat: -23.5114, lng: -46.8764 },
    { city: 'Alphaville (Barueri)', uf: 'SP', oneWayKm: 308, zone: 'GRANDE_SP_MARGINAIS', lat: -23.4975, lng: -46.8528 },
    { city: 'Santana de Parnaíba', uf: 'SP', oneWayKm: 305, zone: 'GRANDE_SP_MARGINAIS', lat: -23.4439, lng: -46.9178 },
    { city: 'Osasco', uf: 'SP', oneWayKm: 316, zone: 'GRANDE_SP_MARGINAIS', lat: -23.5325, lng: -46.7917 },
    { city: 'Carapicuíba', uf: 'SP', oneWayKm: 314, zone: 'GRANDE_SP_MARGINAIS', lat: -23.5225, lng: -46.8358 },
    { city: 'Cotia', uf: 'SP', oneWayKm: 318, zone: 'GRANDE_SP_MARGINAIS', lat: -23.6039, lng: -46.9189 },
    { city: 'Embu das Artes', uf: 'SP', oneWayKm: 328, zone: 'GRANDE_SP_MARGINAIS', lat: -23.6489, lng: -46.8522 },
    { city: 'Taboão da Serra', uf: 'SP', oneWayKm: 326, zone: 'GRANDE_SP_MARGINAIS', lat: -23.6089, lng: -46.7575 },
    { city: 'Guarulhos', uf: 'SP', oneWayKm: 348, zone: 'GRANDE_SP_MARGINAIS', lat: -23.4544, lng: -46.5333 },
    { city: 'Itaquaquecetuba', uf: 'SP', oneWayKm: 365, zone: 'GRANDE_SP_MARGINAIS', lat: -23.4864, lng: -46.3486 },
    { city: 'Suzano', uf: 'SP', oneWayKm: 374, zone: 'GRANDE_SP_MARGINAIS', lat: -23.5428, lng: -46.3108 },
    { city: 'Mogi das Cruzes', uf: 'SP', oneWayKm: 385, zone: 'GRANDE_SP_MARGINAIS', lat: -23.5225, lng: -46.1883 },
    { city: 'Santo André', uf: 'SP', oneWayKm: 352, zone: 'GRANDE_SP_MARGINAIS', lat: -23.6639, lng: -46.5383 },
    { city: 'São Bernardo do Campo', uf: 'SP', oneWayKm: 354, zone: 'GRANDE_SP_MARGINAIS', lat: -23.6914, lng: -46.5647 },
    { city: 'São Caetano do Sul', uf: 'SP', oneWayKm: 348, zone: 'GRANDE_SP_MARGINAIS', lat: -23.6228, lng: -46.5547 },
    { city: 'Diadema', uf: 'SP', oneWayKm: 346, zone: 'GRANDE_SP_MARGINAIS', lat: -23.6861, lng: -46.6228 },
    { city: 'Mauá', uf: 'SP', oneWayKm: 362, zone: 'GRANDE_SP_MARGINAIS', lat: -23.6678, lng: -46.4614 },
    // Vale do Paraíba & Litoral SP
    { city: 'Jacareí', uf: 'SP', oneWayKm: 405, zone: 'OTHER', lat: -23.3053, lng: -45.9658 },
    { city: 'São José dos Campos', uf: 'SP', oneWayKm: 418, zone: 'OTHER', lat: -23.1791, lng: -45.8872 },
    { city: 'Taubaté', uf: 'SP', oneWayKm: 458, zone: 'OTHER', lat: -23.0264, lng: -45.5553 },
    { city: 'Pindamonhangaba', uf: 'SP', oneWayKm: 472, zone: 'OTHER', lat: -22.9239, lng: -45.4617 },
    { city: 'Guaratinguetá', uf: 'SP', oneWayKm: 498, zone: 'OTHER', lat: -22.8164, lng: -45.1925 },
    { city: 'Santos', uf: 'SP', oneWayKm: 408, zone: 'OTHER', lat: -23.9608, lng: -46.3336 },
    { city: 'Cubatão', uf: 'SP', oneWayKm: 394, zone: 'OTHER', lat: -23.8953, lng: -46.4253 },
    { city: 'Guarujá', uf: 'SP', oneWayKm: 425, zone: 'OTHER', lat: -23.9931, lng: -46.2564 },
    // Outros Estados (PR, SC, RS, MG, RJ, MS, GO, DF)
    { city: 'Londrina', uf: 'PR', oneWayKm: 295, zone: 'OTHER', lat: -23.3045, lng: -51.1696 },
    { city: 'Cambé', uf: 'PR', oneWayKm: 305, zone: 'OTHER', lat: -23.2758, lng: -51.2778 },
    { city: 'Arapongas', uf: 'PR', oneWayKm: 332, zone: 'OTHER', lat: -23.4153, lng: -51.4258 },
    { city: 'Apucarana', uf: 'PR', oneWayKm: 348, zone: 'OTHER', lat: -23.5508, lng: -51.4608 },
    { city: 'Maringá', uf: 'PR', oneWayKm: 388, zone: 'OTHER', lat: -23.4205, lng: -51.9333 },
    { city: 'Cascavel', uf: 'PR', oneWayKm: 655, zone: 'OTHER', lat: -24.9555, lng: -53.4552 },
    { city: 'Ponta Grossa', uf: 'PR', oneWayKm: 465, zone: 'OTHER', lat: -25.0945, lng: -50.1633 },
    { city: 'São José dos Pinhais', uf: 'PR', oneWayKm: 535, zone: 'OTHER', lat: -25.5347, lng: -49.2064 },
    { city: 'Curitiba', uf: 'PR', oneWayKm: 525, zone: 'OTHER', lat: -25.4284, lng: -49.2733 },
    { city: 'Joinville', uf: 'SC', oneWayKm: 655, zone: 'OTHER', lat: -26.3044, lng: -48.8464 },
    { city: 'Itajaí', uf: 'SC', oneWayKm: 735, zone: 'OTHER', lat: -26.9078, lng: -48.6619 },
    { city: 'Blumenau', uf: 'SC', oneWayKm: 745, zone: 'OTHER', lat: -26.9194, lng: -49.0661 },
    { city: 'Chapecó', uf: 'SC', oneWayKm: 885, zone: 'OTHER', lat: -27.0964, lng: -52.6183 },
    { city: 'Florianópolis', uf: 'SC', oneWayKm: 825, zone: 'OTHER', lat: -27.5954, lng: -48.5480 },
    { city: 'Caxias do Sul', uf: 'RS', oneWayKm: 1110, zone: 'OTHER', lat: -29.1678, lng: -51.1794 },
    { city: 'Porto Alegre', uf: 'RS', oneWayKm: 1210, zone: 'OTHER', lat: -30.0346, lng: -51.2177 },
    { city: 'Extrema', uf: 'MG', oneWayKm: 375, zone: 'OTHER', lat: -22.8547, lng: -46.3183 },
    { city: 'Pouso Alegre', uf: 'MG', oneWayKm: 445, zone: 'OTHER', lat: -22.2300, lng: -45.9364 },
    { city: 'Varginha', uf: 'MG', oneWayKm: 525, zone: 'OTHER', lat: -21.5514, lng: -45.4303 },
    { city: 'Poços de Caldas', uf: 'MG', oneWayKm: 345, zone: 'OTHER', lat: -21.7878, lng: -46.5614 },
    { city: 'Uberaba', uf: 'MG', oneWayKm: 375, zone: 'OTHER', lat: -19.7472, lng: -47.9319 },
    { city: 'Uberlândia', uf: 'MG', oneWayKm: 480, zone: 'OTHER', lat: -18.9186, lng: -48.2772 },
    { city: 'Contagem', uf: 'MG', oneWayKm: 735, zone: 'OTHER', lat: -19.9319, lng: -44.0536 },
    { city: 'Belo Horizonte', uf: 'MG', oneWayKm: 745, zone: 'OTHER', lat: -19.9167, lng: -43.9345 },
    { city: 'Juiz de Fora', uf: 'MG', oneWayKm: 790, zone: 'OTHER', lat: -21.7642, lng: -43.3503 },
    { city: 'Resende', uf: 'RJ', oneWayKm: 605, zone: 'OTHER', lat: -22.4689, lng: -44.4467 },
    { city: 'Volta Redonda', uf: 'RJ', oneWayKm: 645, zone: 'OTHER', lat: -22.5231, lng: -44.1042 },
    { city: 'Rio de Janeiro', uf: 'RJ', oneWayKm: 755, zone: 'OTHER', lat: -22.9068, lng: -43.1729 },
    { city: 'Três Lagoas', uf: 'MS', oneWayKm: 342, zone: 'OTHER', lat: -20.7847, lng: -51.7008 },
    { city: 'Dourados', uf: 'MS', oneWayKm: 665, zone: 'OTHER', lat: -22.2211, lng: -54.8056 },
    { city: 'Campo Grande', uf: 'MS', oneWayKm: 685, zone: 'OTHER', lat: -20.4697, lng: -54.6201 },
    { city: 'Rio Verde', uf: 'GO', oneWayKm: 685, zone: 'OTHER', lat: -17.7922, lng: -50.9192 },
    { city: 'Goiânia', uf: 'GO', oneWayKm: 695, zone: 'OTHER', lat: -16.6869, lng: -49.2648 },
    { city: 'Anápolis', uf: 'GO', oneWayKm: 745, zone: 'OTHER', lat: -16.3281, lng: -48.9531 },
    { city: 'Brasília', uf: 'DF', oneWayKm: 895, zone: 'OTHER', lat: -15.7975, lng: -47.8919 }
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

function estimateDriveMinutes(roadKm) {
    const km = Math.max(0, Number(roadKm) || 0);
    if (km <= 15) return Math.max(15, Math.round((km / 42) * 60));
    if (km <= 60) return Math.round((km / 68) * 60);
    return Math.round((km / 80) * 60);
}

// Resolve distância rodoviária real + coordenadas (lat/lng) Bauru -> Cidade/UF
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
            lat: known.lat,
            lng: known.lng,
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
        if (cached && cached.one_way_km > 0 && cached.lat && cached.lng) {
            const zone = classifySpZone(cached.city_label);
            return {
                ok: true,
                cityLabel: cached.city_label,
                city: cleanCityName,
                uf,
                lat: cached.lat,
                lng: cached.lng,
                oneWayKm: cached.one_way_km,
                zone,
                isLocalBauru: cached.one_way_km < 25,
                source: cached.source || 'CACHE_ROTA'
            };
        }
    }

    const yardLat = parseFloat(opts.yardLat) || BAURU_HQ_DEFAULT.lat;
    const yardLng = parseFloat(opts.yardLng) || BAURU_HQ_DEFAULT.lng;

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
                        lat: destLat,
                        lng: destLng,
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

function buildGoogleMapsItineraryUrl(stops) {
    const origin = encodeURIComponent(BAURU_HQ_DEFAULT.address);
    const waypoints = (stops || []).map(s => encodeURIComponent(`${s.cityLabel}, Brasil`)).join('/');
    return `https://www.google.com/maps/dir/${origin}/${waypoints}/${origin}`;
}

// Resolve roteiro de 1 até 7 cidades, monta trecho a trecho e calcula o Itinerário Ótimo (Menor KM s/ zigue-zague)
async function resolveMultiStopItinerary(rawStops, opts = {}) {
    const yardLat = parseFloat(opts.yardLat) || BAURU_HQ_DEFAULT.lat;
    const yardLng = parseFloat(opts.yardLng) || BAURU_HQ_DEFAULT.lng;

    const normalizedInputs = (Array.isArray(rawStops) ? rawStops : [])
        .map(item => {
            if (typeof item === 'string') {
                return { city: item.trim(), client: '' };
            }
            return {
                city: String((item && (item.city || item.cityLabel)) || '').trim(),
                client: String((item && (item.client || item.clientName)) || '').trim()
            };
        })
        .filter(x => x.city.length > 0)
        .slice(0, 7);

    if (!normalizedInputs.length) {
        return { ok: false, error: 'Informe ao menos uma cidade de destino.' };
    }

    const resolvedStops = [];
    for (let idx = 0; idx < normalizedInputs.length; idx++) {
        const inp = normalizedInputs[idx];
        const r = await resolveCityDistanceFromBauru(inp.city, opts);
        if (!r.ok) {
            return {
                ok: false,
                error: normalizedInputs.length > 1
                    ? `Parada ${idx + 1}: ${r.error}`
                    : r.error
            };
        }
        resolvedStops.push(Object.assign({}, r, {
            inputIndex: idx,
            clientName: inp.client || ''
        }));
    }

    const n = resolvedStops.length;

    // Caso simples (1 única cidade): preserva 100% os valores oficiais da tabela Bauru <-> Cidade
    if (n === 1) {
        const s0 = resolvedStops[0];
        const driveOneWayMin = estimateDriveMinutes(s0.oneWayKm);
        const circuitRoadKm = round2(s0.oneWayKm * 2);
        const legs = [
            {
                fromLabel: BAURU_HQ_DEFAULT.label,
                toLabel: s0.cityLabel,
                clientName: s0.clientName,
                distanceKm: s0.oneWayKm,
                durationMin: driveOneWayMin,
                isReturnToHq: false
            },
            {
                fromLabel: s0.cityLabel,
                toLabel: BAURU_HQ_DEFAULT.label,
                clientName: '',
                distanceKm: s0.oneWayKm,
                durationMin: driveOneWayMin,
                isReturnToHq: true
            }
        ];
        return {
            ok: true,
            isMultiStop: false,
            stopsCount: 1,
            cityLabel: s0.cityLabel,
            city: s0.city,
            uf: s0.uf,
            zone: s0.zone,
            oneWayKm: s0.oneWayKm,
            circuitRoadKm,
            totalDriveMin: driveOneWayMin * 2,
            isLocalBauru: s0.isLocalBauru,
            source: s0.source,
            stops: resolvedStops.map((s, i) => ({
                order: i + 1,
                cityLabel: s.cityLabel,
                city: s.city,
                uf: s.uf,
                zone: s.zone,
                clientName: s.clientName,
                oneWayFromBauruKm: s.oneWayKm
            })),
            legs,
            isOptimalOrder: true,
            hasBetterSuggestion: false,
            suggestionKind: null,
            savedKm: 0,
            savedMin: 0,
            suggestedStops: null,
            suggestedSummaryLabel: s0.cityLabel,
            googleMapsUrl: buildGoogleMapsItineraryUrl(resolvedStops)
        };
    }

    // Múltiplas paradas (2 a 7 cidades): montar matriz (N+1) x (N+1) onde índice 0 = Sede Bauru
    const points = [{ lat: yardLat, lng: yardLng, label: BAURU_HQ_DEFAULT.label }]
        .concat(resolvedStops.map(s => ({ lat: s.lat, lng: s.lng, label: s.cityLabel, oneWayKm: s.oneWayKm })));

    const totalNodes = points.length;
    const distKmMatrix = Array.from({ length: totalNodes }, () => Array(totalNodes).fill(0));
    const durMinMatrix = Array.from({ length: totalNodes }, () => Array(totalNodes).fill(0));

    // Preencher matriz base determinística (fallback instantâneo)
    for (let i = 0; i < totalNodes; i++) {
        for (let j = 0; j < totalNodes; j++) {
            if (i === j) continue;
            if (i === 0) {
                distKmMatrix[0][j] = resolvedStops[j - 1].oneWayKm;
                durMinMatrix[0][j] = estimateDriveMinutes(distKmMatrix[0][j]);
            } else if (j === 0) {
                distKmMatrix[i][0] = resolvedStops[i - 1].oneWayKm;
                durMinMatrix[i][0] = estimateDriveMinutes(distKmMatrix[i][0]);
            } else {
                const sameCity = normalizeCityKey(resolvedStops[i - 1].cityLabel) === normalizeCityKey(resolvedStops[j - 1].cityLabel) &&
                    resolvedStops[i - 1].uf === resolvedStops[j - 1].uf;
                if (sameCity) {
                    distKmMatrix[i][j] = 10; // deslocamento urbano interno entre 2 clientes na mesma cidade
                    durMinMatrix[i][j] = 18;
                } else {
                    const air = haversineKm(points[i].lat, points[i].lng, points[j].lat, points[j].lng);
                    distKmMatrix[i][j] = Math.max(8, Math.round(air * 1.24));
                    durMinMatrix[i][j] = estimateDriveMinutes(distKmMatrix[i][j]);
                }
            }
        }
    }

    // Consultar malha rodoviária real OSRM Table em 1 única chamada rápida
    let matrixSource = 'TABELA_GEODESICA';
    if (!opts.skipOsrm) {
        try {
            const coordQuery = points.map(p => `${p.lng},${p.lat}`).join(';');
            const osrmTableResp = await fetch(
                `https://router.project-osrm.org/table/v1/driving/${coordQuery}?annotations=distance,duration`,
                { signal: AbortSignal.timeout(4500) }
            );
            if (osrmTableResp.ok) {
                const tbl = await osrmTableResp.json();
                if (Array.isArray(tbl.distances) && tbl.distances.length === totalNodes) {
                    matrixSource = 'OSRM_MALHA_RODOVIARIA';
                    for (let i = 0; i < totalNodes; i++) {
                        for (let j = 0; j < totalNodes; j++) {
                            if (i === j) continue;
                            if (i > 0 && j > 0) {
                                const sameCity = normalizeCityKey(resolvedStops[i - 1].cityLabel) === normalizeCityKey(resolvedStops[j - 1].cityLabel) &&
                                    resolvedStops[i - 1].uf === resolvedStops[j - 1].uf;
                                if (sameCity) {
                                    distKmMatrix[i][j] = 10;
                                    durMinMatrix[i][j] = 18;
                                    continue;
                                }
                            }
                            const dMeters = tbl.distances[i] && tbl.distances[i][j];
                            const tSeconds = tbl.durations && tbl.durations[i] && tbl.durations[i][j];
                            if (typeof dMeters === 'number' && dMeters > 0) {
                                distKmMatrix[i][j] = Math.max(5, Math.round(dMeters / 1000));
                            }
                            if (typeof tSeconds === 'number' && tSeconds > 0) {
                                durMinMatrix[i][j] = Math.max(10, Math.round(tSeconds / 60));
                            } else {
                                durMinMatrix[i][j] = estimateDriveMinutes(distKmMatrix[i][j]);
                            }
                        }
                    }
                }
            }
        } catch (e) {}
    }

    function evaluatePermutation(perm) {
        let roadKm = 0;
        let driveMin = 0;
        const legs = [];
        let prevNode = 0;
        for (let k = 0; k < perm.length; k++) {
            const nodeIdx = perm[k];
            const stopObj = resolvedStops[nodeIdx - 1];
            const legKm = distKmMatrix[prevNode][nodeIdx];
            const legMin = durMinMatrix[prevNode][nodeIdx];
            roadKm += legKm;
            driveMin += legMin;
            legs.push({
                fromLabel: prevNode === 0 ? BAURU_HQ_DEFAULT.label : resolvedStops[prevNode - 1].cityLabel,
                toLabel: stopObj.cityLabel,
                clientName: stopObj.clientName,
                distanceKm: legKm,
                durationMin: legMin,
                isReturnToHq: false
            });
            prevNode = nodeIdx;
        }
        const retKm = distKmMatrix[prevNode][0];
        const retMin = durMinMatrix[prevNode][0];
        roadKm += retKm;
        driveMin += retMin;
        legs.push({
            fromLabel: resolvedStops[prevNode - 1].cityLabel,
            toLabel: BAURU_HQ_DEFAULT.label,
            clientName: '',
            distanceKm: retKm,
            durationMin: retMin,
            isReturnToHq: true
        });
        return { perm, roadKm, driveMin, legs };
    }

    const typedPerm = Array.from({ length: n }, (_, i) => i + 1);
    const typedEval = evaluatePermutation(typedPerm);

    // Otimizador TSP exato (encontra a melhor ordem de visita saindo e voltando p/ Bauru; em empate de circuito <= ~4 km, prioriza a parada mais próxima na ida)
    let bestEval = typedEval;
    let bestScore = typedEval.roadKm + distKmMatrix[0][typedPerm[0]] * 0.025;

    const used = new Array(n + 1).fill(false);
    const curPerm = [];
    function searchPermutations() {
        if (curPerm.length === n) {
            const ev = evaluatePermutation(curPerm.slice());
            const score = ev.roadKm + distKmMatrix[0][curPerm[0]] * 0.025;
            if (score < bestScore - 0.0001) {
                bestScore = score;
                bestEval = ev;
            }
            return;
        }
        for (let idx = 1; idx <= n; idx++) {
            if (!used[idx]) {
                used[idx] = true;
                curPerm.push(idx);
                searchPermutations();
                curPerm.pop();
                used[idx] = false;
            }
        }
    }
    searchPermutations();

    const isSameOrder = typedPerm.every((val, i) => val === bestEval.perm[i]);
    const rawSavedKm = Math.max(0, Math.round(typedEval.roadKm - bestEval.roadKm));
    const rawSavedMin = Math.max(0, Math.round(typedEval.driveMin - bestEval.driveMin));
    const firstTypedFromBauru = distKmMatrix[0][typedPerm[0]];
    const firstOptimalFromBauru = distKmMatrix[0][bestEval.perm[0]];
    const outboundFlipHelpful = !isSameOrder && rawSavedKm < 15 && (firstTypedFromBauru - firstOptimalFromBauru >= 25);
    const significantKmSaving = !isSameOrder && rawSavedKm >= 15;
    const hasBetterSuggestion = significantKmSaving || outboundFlipHelpful;

    const suggestedStops = bestEval.perm.map((nodeIdx, i) => {
        const s = resolvedStops[nodeIdx - 1];
        return {
            order: i + 1,
            cityLabel: s.cityLabel,
            city: s.city,
            uf: s.uf,
            zone: s.zone,
            clientName: s.clientName,
            oneWayFromBauruKm: s.oneWayKm
        };
    });

    const trailLabel = resolvedStops.map(s => s.cityLabel).join(' ➔ ');
    const suggestedSummaryLabel = suggestedStops.map(s => s.cityLabel).join(' ➔ ');
    const allLocalBauru = resolvedStops.every(s => s.isLocalBauru);
    const primaryUf = resolvedStops[resolvedStops.length - 1].uf || resolvedStops[0].uf || 'SP';
    const hasSpCapital = resolvedStops.some(s => s.zone === 'SP_CAPITAL');
    const hasGrandeSp = resolvedStops.some(s => s.zone === 'GRANDE_SP_MARGINAIS');

    return {
        ok: true,
        isMultiStop: true,
        stopsCount: n,
        cityLabel: trailLabel,
        city: resolvedStops[0].city,
        uf: primaryUf,
        zone: hasSpCapital ? 'SP_CAPITAL' : (hasGrandeSp ? 'GRANDE_SP_MARGINAIS' : 'OTHER'),
        oneWayKm: round2(typedEval.roadKm / 2),
        circuitRoadKm: typedEval.roadKm,
        totalDriveMin: typedEval.driveMin,
        isLocalBauru: allLocalBauru,
        source: matrixSource,
        stops: resolvedStops.map((s, i) => ({
            order: i + 1,
            cityLabel: s.cityLabel,
            city: s.city,
            uf: s.uf,
            zone: s.zone,
            clientName: s.clientName,
            oneWayFromBauruKm: s.oneWayKm
        })),
        legs: typedEval.legs,
        isOptimalOrder: !hasBetterSuggestion,
        hasBetterSuggestion,
        suggestionKind: significantKmSaving ? 'SAVE_KM' : (outboundFlipHelpful ? 'OUTBOUND_ORDER' : null),
        savedKm: significantKmSaving ? rawSavedKm : 0,
        savedMin: significantKmSaving ? rawSavedMin : 0,
        optimalCircuitRoadKm: bestEval.roadKm,
        optimalDriveMin: bestEval.driveMin,
        suggestedStops,
        suggestedLegs: bestEval.legs,
        suggestedSummaryLabel,
        googleMapsUrl: buildGoogleMapsItineraryUrl(resolvedStops),
        suggestedGoogleMapsUrl: buildGoogleMapsItineraryUrl(suggestedStops)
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

// Avalia Rodízio Municipal de São Paulo em 1 cidade ou em todas as paradas de um roteiro
function evaluateSpRodizio(plate, cityOrStopsInput, startIso, endIso) {
    if (Array.isArray(cityOrStopsInput)) {
        let firstWarning = null;
        for (const item of cityOrStopsInput) {
            const cityStr = typeof item === 'string' ? item : (item && (item.city || item.cityLabel));
            if (!cityStr) continue;
            const check = evaluateSpRodizio(plate, cityStr, startIso, endIso);
            if (check.blocked) return check;
            if (check.warning && !firstWarning) firstWarning = check;
        }
        return firstWarning || { restricted: false, blocked: false, warning: false, zone: 'OTHER', rodizioInfo: getPlateRodizioInfo(plate) };
    }

    const rod = getPlateRodizioInfo(plate);
    const zone = classifySpZone(cityOrStopsInput);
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
        circuitRoadKm = null, // Quando roteiro tem 2+ cidades, recebe o KM real do circuito fechado na rodovia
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
    const roundTripKm = (circuitRoadKm !== null && circuitRoadKm !== undefined && Number(circuitRoadKm) > 0)
        ? round2(Number(circuitRoadKm))
        : round2(oneWayKm * 2);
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
        oneWayKm: round2(roundTripKm / 2),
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
    BAURU_HQ_DEFAULT,
    KNOWN_CITIES_FROM_BAURU,
    VEHICLE_TANK_LITERS_BY_PLATE,
    resolveVehicleTankLiters,
    normalizeCityKey,
    extractUf,
    classifySpZone,
    resolveCityDistanceFromBauru,
    resolveMultiStopItinerary,
    buildGoogleMapsItineraryUrl,
    getPlateRodizioInfo,
    evaluateSpRodizio,
    calculateTravelAdvanceQuote,
    businessHoursElapsed,
    round2
};
