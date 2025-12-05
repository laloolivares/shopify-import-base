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
const datafileName = process.env.ZECAT_ENDPOINT.replaceAll('/', '-') + 'exported-data.json';
var slugify = require('voca/slugify');

let writer;
let products_list = [];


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
          const _product = {};
          _product.product = {};
          _product.product.metafields = [];
          _product.product.variants = [];
          _product.media = [];
          // base product
          _product.product.title = p.name;
          _product.product.sku = 'zct-' + p.external_id;
          _product.product.handle = slugify(p.sku + '-' + p.name);
          _product.product.descriptionHtml = p.description;
          _product.product.vendor = "ZECAT";
          _product.product.status = "ACTIVE";
          // media
          const images = p.images;
          if(images.lenght > 0) {
            images.forEach((i, idx) => {
              const _image = {};
              _image.mediaContentType = 'IMAGE';
              _image.alt = (typeof i.variant !== 'undefined' &&  i.variant !== null) ? p.name + ' / ' + i.variant : p.name + ' / ' + idx;
              _image.originalSource = i.image_url;
              _product.media.push(_image);
            })
          }

          // variants

          // tags

          const _tags = p.families;
          _product.product.tags = '';
          for(const _t of _tags) {
            _product.product_tags = _t.show == true ? _t.description + ',' : '';
          }


          // origin
          _product.metafields.push({ namespace: "custom", key: "origen", value: "Proveedor local" });
          // 
          products_list.push(_product);
        })
        console.log(JSON.stringify(products_list));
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



