const axios = require('axios');
const bottleneck = require('bottleneck');
require('dotenv').config();
const crypto = require('crypto');
const { DateTime } = require('luxon');
const fs = require('fs');
const StreamArray = require('stream-json/streamers/StreamArray');
const tmp = require('tmp');
const { error } = require('console');
const currentDate = new Date();
const formattedDate = currentDate.toISOString().split('T')[0];
const datafilePath = `./data/promoimport/${formattedDate}/`;
const datafileName = 'exported-data.json';
let writer;

//

let datafileExists = fs.existsSync(datafilePath + datafileName);

if (!datafileExists) {

    fs.mkdirSync(datafilePath, { recursive: true });

    axios.interceptors.request.use(request => {
        console.log('Starting Request', JSON.stringify(request, null, 2));
        return request;
    })

    axios.interceptors.response.use(
        (response) => response,
        (error) => {
            console.log('Axios response error\n');
            const status = error?.response?.status;
            console.log('Status : ' + status + '\n');
            return Promise.reject(error.message || error);
        }
    );

    const response = axios.get(process.env.PROMOIMPORT_API_BASE_URL, {
        params: {
            'type': 'json',
            'token': process.env.PROMOIMPORT_API_TOKEN
        },
        headers: {
            accept: 'application/json'
        },
        transformResponse: res => res,
        responseType: 'stream'
    })

    response.then(
        res => {
            writer = fs.createWriteStream(datafilePath + datafileName);
            res.data.pipe(writer);
            return new Promise((resolve, reject) => {
                writer.on('finish', resolve);
                writer.on('error', reject);
            })
        }
    ).then(() => {
        const jsonStream = fs.createReadStream(datafilePath + datafileName).pipe(StreamArray.withParser());

        jsonStream.on('data', ({ key, value }) => {
            console.log(key +' ---- ' + JSON.stringify(value) + '\n');
        })

        jsonStream.on('end', () => {
            console.log('Finished processing JSON');
        });

        jsonStream.on('error', () => {
            console.log('Error reading JSON stream');
            process.exit();

        });

    }).catch(err => {
        console.log('Error downloading Promoimport product data: \n' + err);
        process.exit();
    })
} else {
    console.log('File already exists');
}



