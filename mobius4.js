// mobius 4 vesion number: 0.1.0

// .env 파일에서 환경변수 로드
require('dotenv').config();

// detect host IP for CSE_POA and MQTT when not provided by env
const os = require('os');
function detectHostIP() {
    if (process.env.SERVER_IP) return process.env.SERVER_IP;
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
        for (const iface of ifaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return null;
}
const DETECTED_HOST_IP = detectHostIP() || 'localhost';
process.env.SERVER_IP = process.env.SERVER_IP || DETECTED_HOST_IP;
process.env.MQTT_IP = process.env.MQTT_IP || DETECTED_HOST_IP;

const dbDebugger = require('debug')('mobius4:db');
const db = require('./db/init');

const mqtt = require('./bindings/mqtt');

if ("dev" === process.env.NODE_ENV) {
    // do something
    dbDebugger('debugging in dev environment');
}

// db connect
db.init_db();

// start http server
require('./bindings/http');

// start mqtt client
mqtt.init_client();



const config = require('config');

// Register with a master IN-CSE if REGISTRAR_IP is explicitly provided.
// This allows any cse_type (including IN-CSE=1) to register once on startup.
// City master IN-CSE leaves REGISTRAR_IP unset → runs standalone.
// Tenant IN-CSE sets REGISTRAR_IP → registers with city master.
if (process.env.REGISTRAR_IP) {
    const { registree } = require('./cse/registree');
    registree();
}


// start expired resource cleanup
const { expired_resource_cleanup } = require('./cse/hostingCSE');

setInterval(expired_resource_cleanup, config.cse.expired_resource_cleanup_interval_days * 24 * 60 * 60 * 1000);