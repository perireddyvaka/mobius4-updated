'use strict';

const coap = require('coap');
const config = require('config');
const { nanoid } = require('nanoid');

const logger = require('../logger').child({ module: "coap", binding: "coap" });
const metrics = require('../metrics');

let coapServer = null;

// oneM2M op codes
const METHOD_TO_OP = { GET: 2, POST: 1, PUT: 3, DELETE: 4 };

// oneM2M RSC → CoAP response code (aligned with HTTP status codes)
const RSC_TO_COAP = {
    2000: '2.05',   // OK          → Content (200)
    2001: '2.01',   // CREATED     → Created (201)
    2002: '2.02',   // DELETED     → Deleted (204)
    2004: '2.04',   // UPDATED     → Changed (200)
    4000: '4.00',   // BAD_REQUEST (400)
    4001: '4.01',   // UNAUTHORIZED (401)
    4003: '4.03',   // FORBIDDEN (403)
    4004: '4.04',   // NOT_FOUND (404)
    4005: '4.05',   // OPERATION_NOT_ALLOWED (405)
    4006: '4.06',   // NOT_ACCEPTABLE (406)
    4015: '4.15',   // UNSUPPORTED_MEDIA_TYPE (415)
    4101: '4.04',   // TARGET_NOT_FOUND
    4102: '4.04',   // TARGET_NOT_ACCESSIBLE
    4103: '4.03',   // ACCESS_DENIED
    4104: '4.05',   // OPERATION_NOT_ALLOWED
    4105: '4.09',   // CONFLICT (409)
    4106: '4.00',   // MAX_NUMBER_OF_MEMBER_EXCEEDED
    4107: '4.00',   // GROUP_MEMBER_TYPE_INCONSISTENT
    4108: '4.00',   // TARGET_NOT_SUBSCRIBABLE
    4109: '4.03',   // ORIGINATOR_HAS_ALREADY_REGISTERED
    5000: '5.00',   // INTERNAL_SERVER_ERROR (500)
    5001: '5.01',   // NOT_IMPLEMENTED (501)
};

function rsc_to_coap_code(rsc) {
    const key = parseInt(rsc, 10);
    return RSC_TO_COAP[key] || '5.00';
}

// Parse oneM2M CoAP options from the request
function parse_coap_options(coapReq) {
    const opts = {};
    for (const opt of coapReq.options) {
        const name = typeof opt.name === 'number' ? opt.name : parseInt(opt.name, 10);
        const val = Buffer.isBuffer(opt.value) ? opt.value.toString('utf8') : String(opt.value);
        switch (name) {
            case 256: opts.fr = val; break;   // onem2m-fr
            case 257: opts.rqi = val; break;  // onem2m-rqi
            case 267: opts.ty = parseInt(val, 10); break; // onem2m-ty
            case 269: opts.rvi = val; break;  // onem2m-rvi
            case 255: opts.rsc = parseInt(val, 10); break; // onem2m-rsc
        }
    }
    return opts;
}

// Parse filter criteria from CoAP URL query string (aligned with http.js)
function parse_filter_criteria(url) {
    const qIdx = url.indexOf('?');
    if (qIdx === -1) return {};

    const fc = {};
    const queryString = url.slice(qIdx + 1);
    const pairs = queryString.split('&');
    
    for (const pair of pairs) {
        const [k, v] = pair.split('=');
        if (!k) continue;
        const decoded = decodeURIComponent(v || '');
        
        // Numeric fields (except ty which can be multi-value)
        if (['fu', 'lim', 'lvl', 'ofst', 'rcn', 'drt', 'sza', 'szb', 'sts', 'stb', 'exb', 'exa', 'gmty', 'gsf'].includes(k)) {
            fc[k] = parseInt(decoded, 10) || 0;
        }
        // ty can be a space-separated list of integers (aligned with http.js)
        else if (k === 'ty') {
            const parts = decoded.split(' ');
            fc[k] = parts.length === 1 ? parseInt(parts[0], 10) : parts.map(p => parseInt(p, 10));
        }
        // Array fields (space-separated)
        else if (['lbl', 'cty', 'tids', 'name', 'cnd', 'or'].includes(k)) {
            fc[k] = decoded.split(' ');
        }
        // Special fields
        else if (k === 'sqi') {
            try {
                fc[k] = JSON.parse(decoded);
            } catch {
                fc[k] = decoded;
            }
        }
        else if (k === 'geom') {
            try {
                fc[k] = JSON.parse(decoded);
            } catch {
                fc[k] = decoded;
            }
        }
        // String fields
        else if (['crb', 'cra', 'ms', 'us', 'rn', 'cr', 'aei', 'smf', 'fo'].includes(k)) {
            fc[k] = decoded;
        }
        // Default
        else {
            fc[k] = decoded;
        }
    }
    return fc;
}

// CoAP URL path → oneM2M 'to' param (strip query string)
function parse_to(url) {
    const qIdx = url.indexOf('?');
    let path = qIdx === -1 ? url : url.slice(0, qIdx);
    // Handle special paths (same as http.js)
    if (path.includes('/_')) {
        path = path.replace('/_/', '//');
    } else if (path.includes('/~')) {
        path = path.replace('/~/', '/');
    }
    return path.startsWith('/') ? path.slice(1) : path;
}

// Set oneM2M response options on the CoAP response
function set_response_options(coapRes, resp_prim) {
    if (resp_prim.rsc !== undefined) {
        coapRes.setOption('255', Buffer.from(String(resp_prim.rsc)));
    }
    if (resp_prim.rqi) {
        coapRes.setOption('257', Buffer.from(resp_prim.rqi));
    }
    if (resp_prim.rvi) {
        coapRes.setOption('269', Buffer.from(resp_prim.rvi));
    }
}

async function coap_receiver(coapReq, coapRes) {
    const startTime = Date.now(); // ← FIXED: Added startTime
    
    try {
        const reqPrim = require('../cse/reqPrim');
        const op = METHOD_TO_OP[coapReq.method];
        if (!op) {
            coapRes.code = '4.05';
            coapRes.end('Method not allowed');
            return;
        }

        const opts = parse_coap_options(coapReq);

        logger.info({ opts }, 'CoAP options parsed');

        const req_prim = {
            op,
            to: parse_to(coapReq.url),
            fr: opts.fr || 'CAdmin',
            rqi: opts.rqi || nanoid(8),
            rvi: opts.rvi || config.cse.versions[0],
        };

        if (op === 1 && opts.ty) {
            req_prim.ty = opts.ty;
        }

        // Parse filter criteria (aligned with http.js)
        const fc = parse_filter_criteria(coapReq.url);
        if (Object.keys(fc).length > 0) {
            // rcn lives at top level per the spec
            if (fc.rcn !== undefined) { req_prim.rcn = fc.rcn; delete fc.rcn; }
            // rt (result type) also at top level
            if (fc.rt !== undefined) {
                req_prim.rt = { rtv: parseInt(fc.rt, 10) };
                delete fc.rt;
            }
            // drt at top level
            if (fc.drt !== undefined) {
                req_prim.drt = parseInt(fc.drt, 10);
                delete fc.drt;
            }
            // atrl at top level (as pc)
            if (fc.atrl !== undefined) {
                req_prim.pc = { atrl: fc.atrl.split(' ') };
                delete fc.atrl;
            }
            // sqi at top level (aligned with http.js — not inside fc)
            if (fc.sqi !== undefined) {
                req_prim.sqi = fc.sqi;
                delete fc.sqi;
            }
            // Everything else goes into fc
            if (Object.keys(fc).length > 0) req_prim.fc = fc;
        }

        // Payload / primitive content
        const payload = coapReq.payload?.toString('utf8');
        if (payload && payload.length > 0) {
            try {
                req_prim.pc = JSON.parse(payload);
            } catch (err) { // ← FIXED: Added err variable
                logger.warn({ 
                    error: err.message, 
                    payload: payload.substring(0, 100) 
                }, 'Invalid JSON payload');
                coapRes.code = '4.00';
                coapRes.setOption('255', Buffer.from('4000'));
                if (coapReq.options) {
                    const rqi = opts.rqi || 'unknown';
                    coapRes.setOption('257', Buffer.from(rqi));
                }
                coapRes.end('Invalid JSON payload');
                return;
            }
        }

        logger.debug({ 
            url: coapReq.url, 
            method: coapReq.method, 
            rqi: req_prim.rqi, 
            op, 
            to: req_prim.to,
            payloadSize: payload?.length || 0
        }, 'CoAP request received');

        metrics.coapRequestsTotal?.inc();

        const resp_prim = await reqPrim.prim_handling(req_prim);

        coapRes.code = rsc_to_coap_code(resp_prim.rsc);
        set_response_options(coapRes, resp_prim);

        if (resp_prim.pc) {
            coapRes.setOption('12', Buffer.from([50])); // Content-Format: application/json
            coapRes.end(JSON.stringify(resp_prim.pc));
        } else {
            // For DELETE, send empty response with proper code
            if (op === 4 && resp_prim.rsc === 2002) {
                coapRes.code = '2.02';
            }
            coapRes.end('');
        }

        const duration = Date.now() - startTime;
        logger.debug({ 
            code: coapRes.code, 
            rsc: resp_prim.rsc, 
            rqi: resp_prim.rqi,
            durationMs: duration
        }, 'CoAP response sent');

    } catch (err) {
        logger.error({ err }, 'CoAP receiver uncaught error');
        coapRes.code = '5.00';
        coapRes.setOption('255', Buffer.from('5000'));
        coapRes.end('Internal server error');
    }
}

exports.init_server = async function () {
    if (!config.get('coap.enabled')) {
        logger.info('CoAP binding disabled by configuration');
        return;
    }

    const port = config.get('coap.port') || 5683;

    coapServer = coap.createServer({ 
        type: 'udp4',
        block2: { 
            size: 1024
        }
    });
    coapServer.on('request', coap_receiver);

    await new Promise((resolve, reject) => {
        coapServer.listen(port, (err) => {
            if (err) return reject(err);
            resolve();
        });
    });

    logger.info({ port }, 'CoAP server listening');
};

exports.coap_transmitter = async function (nu_url, req_prim) {
    return new Promise((resolve) => {
        try {
            const parsed = new URL(nu_url);
            const options = {
                host: parsed.hostname,
                port: parseInt(parsed.port, 10) || 5683,
                method: 'POST',
                pathname: parsed.pathname,
            };

            const outReq = coap.request(options);

            if (req_prim.fr) outReq.setOption('256', Buffer.from(req_prim.fr));
            if (req_prim.rqi) outReq.setOption('257', Buffer.from(req_prim.rqi));
            if (req_prim.rvi) outReq.setOption('269', Buffer.from(req_prim.rvi));

            outReq.setOption('12', Buffer.from([50]));

            if (req_prim.pc) {
                outReq.write(JSON.stringify(req_prim.pc));
            }

            outReq.on('response', (res) => {
                logger.debug({ code: res.code, rqi: req_prim.rqi }, 'CoAP transmitter response received');
                resolve(true);
            });

            outReq.on('error', (err) => {
                logger.error({ err, nu: nu_url }, 'CoAP transmitter error');
                resolve(false);
            });

            outReq.end();

        } catch (err) {
            logger.error({ err, nu: nu_url }, 'CoAP transmitter setup error');
            resolve(false);
        }
    });
};

exports.disconnect = async function () {
    if (!coapServer) return;
    await new Promise((resolve) => coapServer.close(resolve));
    coapServer = null;
    logger.info('CoAP server stopped');
};