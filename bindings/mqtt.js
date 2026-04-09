const MQTT = require("async-mqtt");
const config = require("config");
const os = require('os');

const reqPrim = require('../cse/reqPrim');
let mqtt_client = null;

function getLocalIPv4() {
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

function buildCandidates() {
    const envIp = process.env.MQTT_IP;
    const cfgIp = (config && config.mqtt && config.mqtt.ip) ? config.mqtt.ip : null;
    const detected = getLocalIPv4();
    // prefer explicit env over config file, then common hostnames and detected IP
    const list = [envIp, cfgIp, 'localhost', 'host.docker.internal', detected];
    return list.filter((v, i) => v && list.indexOf(v) === i);
}

function tryConnect(endpoint, timeout = 3000) {
    return new Promise((resolve, reject) => {
        const client = MQTT.connect(endpoint);
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                try { client.end(true); } catch (e) {}
                reject(new Error('connect timeout'));
            }
        }, timeout);

        client.once('connect', () => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(client);
            }
        });

        client.once('error', (err) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                try { client.end(true); } catch (e) {}
                reject(err);
            }
        });
    });
}

exports.init_client = async function () {
    const port = (config && config.mqtt && config.mqtt.port) ? config.mqtt.port : process.env.MQTT_PORT || 1883;
    const candidates = buildCandidates();

    let connected = false;
    for (const ip of candidates) {
        const endpoint = `tcp://${ip}:${port}`;
        console.log('Trying MQTT endpoint:', endpoint);
        try {
            mqtt_client = await tryConnect(endpoint, 3000);
            connected = true;
            console.log('MQTT client connected to:', endpoint);
            break;
        } catch (err) {
            console.log(`Failed to connect to ${endpoint}: ${err.message}`);
        }
    }

    if (!connected) {
        console.log('Unable to connect to any MQTT endpoint. MQTT disabled.');
        mqtt_client = null;
        return;
    }

    mqtt_client.on('message', mqtt_receiver);

    try {
        await mqtt_client.subscribe(`/oneM2M/req/+${config.cse.cse_id}/json`);
        await mqtt_client.subscribe('self/datasetManager/#');
    } catch (err) {
        console.log(err.stack);
        try { await mqtt_client.end(); } catch (e) {}
        mqtt_client = null;
    }
}

async function mqtt_receiver(req_topic, req_prim_str) {
    const originator = req_topic.split('/')[3]; // topic: /oneM2M/req/<originator>/<receiver_id>/json
    const resp_topic = '/oneM2M/resp/' + originator +  '/' + config.cse.cse_id.split('/')[1] + '/json';

    const req_prim = JSON.parse(req_prim_str.toString());

    console.log('\na req prim received over MQTT: ', JSON.stringify(req_prim, null, 2));

    if (req_topic.startsWith('self/datasetManager/')) {
        const { self_noti_handler } = require('../cse/noti');
        self_noti_handler(req_topic, req_prim);
        // self notification is not ordinary oneM2M requests so return here
        return;
    }

    const resp_prim = await reqPrim.prim_handling(req_prim);

    const publishAsync = (topic, payload) => {
        if (!mqtt_client) return Promise.reject(new Error('mqtt client not available'));
        // preferred: async-mqtt client provides a promise-returning publish
        if (typeof mqtt_client.publish === 'function') return mqtt_client.publish(topic, payload);
        // fallback: underlying mqtt.js client may be at mqtt_client.client or mqtt_client._client
        const underlying = mqtt_client.client || mqtt_client._client || mqtt_client;
        if (typeof underlying.publish === 'function') {
            return new Promise((resolve, reject) => {
                try {
                    underlying.publish(topic, payload, (err) => {
                        if (err) return reject(err);
                        resolve();
                    });
                } catch (e) { reject(e); }
            });
        }
        return Promise.reject(new Error('no publish function available'));
    };

    try {
        await publishAsync(resp_topic, JSON.stringify(resp_prim));
        console.log('\nmqtt client sent a msg to the topic: ', resp_topic);
        console.log('mqtt client sent this msg: ', JSON.stringify(resp_prim, null, 2));
    } catch (err) {
        console.log(err.stack || err);
    }
}

exports.mqtt_transmitter = async function (req_topic, req_prim) {
    if (!mqtt_client) {
        console.log('MQTT transmit skipped: client not available');
        return false;
    }

    const publishAsync = (topic, payload) => {
        if (typeof mqtt_client.publish === 'function') return mqtt_client.publish(topic, payload);
        const underlying = mqtt_client.client || mqtt_client._client || mqtt_client;
        if (typeof underlying.publish === 'function') {
            return new Promise((resolve, reject) => {
                try {
                    underlying.publish(topic, payload, (err) => {
                        if (err) return reject(err);
                        resolve();
                    });
                } catch (e) { reject(e); }
            });
        }
        return Promise.reject(new Error('no publish function available'));
    };

    try {
        await publishAsync(req_topic, JSON.stringify(req_prim));
        console.log('\nmqtt client sent a msg to the topic: ', req_topic);
        console.log('a prim sent over MQTT: ', JSON.stringify(req_prim, null, 2));
    } catch (err) {
        console.log(err.stack || err);
        return false;
    }

    return true;
}
