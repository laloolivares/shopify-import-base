// SKU = external_id, SKU variantes = external_id + element_code_1 + element_code_2 + element_code_3 
// Location Id : 77996949686

const axios = require('axios');
const bottleneck = require('bottleneck');
require('dotenv').config();
const crypto = require('crypto');
const { DateTime } = require('luxon');
const fs = require('fs');
const fsExtra = require('fs-extra');
const tmp = require('tmp');
const { error } = require('console');
const currentDate = new Date();
const formattedDate = currentDate.toISOString().split('T')[0];
const formattedDate4Log = currentDate.toISOString().replace(':', '_');
const datafilePath = `./data/zecat/${formattedDate}/`;
const datafileName = process.env.ZECAT_ENDPOINT.replaceAll('/', '-') + 'exported-data.json';
const processedDatafileName = process.env.ZECAT_ENDPOINT.replaceAll('/', '-') + 'proccessed-data.json';
var slugify = require('voca/slugify');
const { type } = require('os');
const { createAdminApiClient } = require('@shopify/admin-api-client');
const winston = require("winston");
const { default: Bottleneck } = require('bottleneck');

const logger = winston.createLogger({
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json()
    ),
    transports: [
        new winston.transports.File({ filename: `./data/zecat/import-log-${formattedDate4Log}.log` })
    ]
});

//

const getPublicationsQuery = `query publications ($quantity: Int) {
      publications(first: $quantity) {
        edges {
          node {
            id
            autoPublish
          }
        }
      }
    }`;

const channelQuery = `query channel ($id: ID!) {
      channel(id: $id) {
        id  
        handle
        name
      }
    }`;

const client = createAdminApiClient({
    storeDomain: process.env.SHOPIFY_STORE_DOMAIN,
    apiVersion: process.env.SHOPIFY_API_VERSION,
    accessToken: process.env.SHOPIFY_STORE_TOKEN,
    logger: (logContent) => {
        logger.info(JSON.stringify(logContent))
    },
    isTesting: true
});

try {
    client.request(getPublicationsQuery, {
        variables: {
            quantity: 10,
        }
    }).then((res) => {
        const { data, errors, extensions } = res;
        console.log(JSON.stringify(data.publications));
    })
    client.request(channelQuery, {
        variables: {
            id: "gid://shopify/Publication/165946359901"
        }
    }).then((res) => {
        console.log(JSON.stringify(res));
    })
} catch (err) {
    console.log(JSON.stringify(err))
}