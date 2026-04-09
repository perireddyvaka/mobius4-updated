const axios = require('axios');

const config = require('config');
const registree = config.cse;
const registrar = config.cse.registrar;


exports.registree = async function () {
    // Register this tenant IN-CSE with the city master IN-CSE (one-time, on startup).
    // Creates a <remoteCSE> resource on the city server representing this tenant node.
    // One-way registration: city can see tenant, tenant cannot see city.
    const url = `http://${registrar.ip}:${registrar.port}/${registrar.csebase_rn}`;
    const headers = {
        'X-M2M-RI': 'cse_creation_on_registrar',
        'X-M2M-Origin': config.cse.cse_id,
        'Content-Type': 'application/json; ty=16',
        'Accept': 'application/json'
    };
    const body = {
        "m2m:csr": {
            cst: parseInt(registree.cse_type),
            poa: registree.poa,
            cb: registree.cse_id + '/' + registree.csebase_rn,
            csi: registree.cse_id,
            rr: true,
            srv: registree.versions
        }
    };

    try {
        const response = await axios.post(url, body, { headers });
        if (response.status === 201) {
            console.log('Successfully registered with city master IN-CSE');
        } else {
            console.log('Registration with city master returned unexpected status:', response.status);
        }
    } catch (err) {
        console.error('Registration with city master failed:', err.message);
    }

    // NOTE: No local <remoteCSE> is created here for the city.
    // This enforces strict one-way visibility — the city IN-CSE is never
    // stored or visible in this tenant CSE's resource tree.
}