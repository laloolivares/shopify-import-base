// SKU = external_id, SKU variantes = external_id + element_code_1 + element_code_2 + element_code_3 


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
const datafilePath = `./data/zecat/${formattedDate}/`;
const datafileName = process.env.ZECAT_ENDPOINT.replaceAll('/','-') +'exported-data.json';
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

  const response = axios.get(process.env.ZECAT_API_BASE_URL + process.env.ZECAT_ENDPOINT + "?page=1&limit=999", {
    headers: {
      'Accept': 'application/json',
      'Authorization': 'Bearer ' + process.env.ZECAT_API_TOKEN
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
    fsExtra.readJSON(datafilePath + datafileName)
      .then((jsonData) => {
        const products = jsonData.generic_products;
        products.forEach((p) => {
          console.log(JSON.stringify(p) + '\n');
        })
      }).
      catch((err) => {
        console.log(JSON.stringify(err));
      })
  }).catch((err) => {
    console.log('Error downloading Zecat product data: \n' + JSON.stringify(err));
    process.exit();
  })
} else {
  console.log('File already exists');
  fsExtra.readJSON(datafilePath + datafileName)
    .then((jsonData) => {
      const products = jsonData.generic_products;
      products.forEach((p) => {
        console.log(JSON.stringify(p) + '\n');
      })
    }).
    catch((err) => {
      console.log(JSON.stringify(err));
    })
}



