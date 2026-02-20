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
const Database = require('better-sqlite3');
const db = new Database(`./data/databases/shared.sqlite3`, {
  fileMustExist: true,
  verbose: console.log
});

const logger = winston.createLogger({
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [
    new winston.transports.File({ filename: `./data/zecat/import-log-${formattedDate4Log}.log` })
  ]
});

// limiter

const limiter = new Bottleneck({
  maxConcurrent: 1,
  minTime: 3000
});


let writer;
let products_list = [];

const default_tag = 'Otros';


// Operations

const createProductSetOperation = `mutation createProduct( $productSet: ProductSetInput! ) {
			  productSet(input: $productSet ) {
			    product {
			        id
			        variants( first: 100 ) {
			        nodes {
			            id
			            inventoryItem {
			                id
			            }
			        }
			      }
			    }
			    userErrors {
			        code
			        field
			        message
			    }
		    }
		}`;

const upsertProductSetOperation = `mutation upsertProduct( $productSet: ProductSetInput! , $identifier: ProductSetIdentifiers) {
			  productSet(input: $productSet , identifier: $identifier ) {
			    product {
			        id
			        variants( first: 100 ) {
			        nodes {
			            id
			            inventoryItem {
			                id
			            }
			        }
			      }
			    }
			    userErrors {
			        code
			        field
			        message
			    }
		    }
		}`;

const updateVariantInventoryOperation = `mutation inventoryItemUpdate( $id:ID!, $input: InventoryItemInput! ) {
		    inventoryItemUpdate( id: $id, input: $input ) {
			   inventoryItem {
			      id
			   }
			   userErrors {
			      field
			      message
			  }
			}
		}`;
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
  ).catch((err) => {
    console.log('Error downloading Zecat product data: \n' + JSON.stringify(err));
    process.exit();
  })
} else {
  console.log('File already exists');
  fsExtra.readJSON(datafilePath + datafileName)
    .then((jsonData) => {
      const products = jsonData.generic_products;
      products.forEach((p) => {
        let _product = {};
        _product.data = {};
        _product.data.metafields = [];
        _product.data.variants = [];
        _product.data.files = [];
        _product.data.productOptions = [];
        _product.status = "success";
        _product.inventory_item_update = new Array();
        // base product
        _product.data.title = p.name;
        // _product.data.sku = 'zct-' + p.external_id;
        _product.data.handle = slugify(p.external_id + '-' + p.name);
        _product.data.descriptionHtml = p.description;
        _product.data.vendor = "ZECAT";
        _product.data.status = "ACTIVE";
        // media
        const images = p.images;

        let _featured_image = null;
        if (images.length > 0) {
          images.forEach((i, idx) => {
            let _image = {};
            _image.contentType = 'IMAGE';
            _image.alt = (typeof i.variant !== 'undefined' && i.variant !== null) ? p.name + ' / ' + i.variant.replace('/ .', '').trim() : p.name + ' (imagen ' + (idx + 1) + ')';
            _image.originalSource = `${process.env.IMAGE_PROXY}?url=${encodeURI(i.image_url)}`;
            // _image.filename = slugify(`${p.external_id}-${p.name}-${idx + 1}`) + '.webp';
            if (!i.main) {
              _product.data.files.push(_image);
            } else {
              _featured_image = _image;
              _featured_image.alt = p.name;
            }
          })
          if (_featured_image !== null) {
            _product.data.files.unshift(_featured_image);
          }
        }
        // variants
        let _options_names = new Array();
        let _options_values = new Array();
        let _variants_inventory_update = new Array();
        const variants = p.products;
        if (variants.length > 0) {

          variants.forEach((v, idx) => {
            let _variant = {};
            _variant.price = p.price;
            _variant.compareAtPrice = null;
            _variant.sku = 'zct-' + v.sku;
            _variant.optionValues = new Array();
            _variant.inventoryQuantities = new Array();
            _variant.inventoryPolicy = 'DENY';
            let _inventory_item_update = {};
            _inventory_item_update.tracked = true;
            if (v.size !== "") {
              _variant.optionValues.push({
                'optionName': "Talla",
                'name': v.size.trim()
              });
              _options_names.push("Talla");
              _options_values.push(`Talla:${v.size.trim()}`)
            }
            if (v.color !== "") {
              _variant.optionValues.push({
                'optionName': "Color",
                'name': v.color.trim()
              });
              _options_names.push("Color");
              _options_values.push(`Color:${v.color.trim()}`)
            }
            if (["1", "81"].indexOf(v.attribute_1) !== -1) {
              _variant.optionValues.push({
                'optionName': "Color",
                'name': v.element_description_1.trim()
              });
              _options_names.push("Color");
              _options_values.push(`Color:${v.element_description_1.trim()}`)
            }
            if (v.attribute_2 === "86") {
              _variant.optionValues.push({
                'optionName': "Color 2",
                'name': v.element_description_2.trim()
              })
              _options_names.push("Color 2");
              _options_values.push(`Color 2:${v.element_description_2.trim()}`)
            }
            if (v.attribute_3 === "84" && v.element_description_3.replace('.', '').trim() !== '') {
              _variant.optionValues.push({
                'optionName': "Materialidad",
                'name': v.element_description_3.trim()
              })
              _options_names.push("Materialidad");
              _options_values.push(`Materialidad:${v.element_description_3.trim()}`)
            }
            if (v.attribute_1 === '84' && v.element_description_1.replace('.', '').trim() !== '') {
              _variant.optionValues.push({
                'optionName': "Materialidad",
                'name': v.element_description_1.trim()
              })
              _options_names.push("Materialidad");
              _options_values.push(`Materialidad:${v.element_description_1.trim()}`)
            }
            _variant.inventoryQuantities.push({
              'locationId': 'gid://shopify/Location/' + process.env.SHOPIFY_LOCATION_ID,
              'name': 'available',
              'quantity': Math.abs(v.stock),
            })
            _product.data.variants.push(_variant);
            _product.inventory_item_update.push(_inventory_item_update);
          })
        }
        // Options
        _options_names = [...new Set(_options_names)];
        _options_values = [...new Set(_options_values)];
        _options_names.forEach((o, i) => {
          let _tmpOption = {};
          _tmpOption.name = o;
          _tmpOption.position = i + 1;
          _tmpOption.values = null;
          let _optionValuesTmp = [];
          _options_values.forEach((v, i) => {
            if (v.indexOf(o + ':') !== -1) {
              _optionValuesTmp.push({ "name": v.replaceAll(o + ':', '').trim() });
            }
          });
          _tmpOption.values = _optionValuesTmp;
          _product.data.productOptions.push(_tmpOption);
        });

        // tags
        let _tags = p.families;

        let _tagsString = '';
        let _tagsArray = new Array();
        _tags.forEach((_t, _i) => {
          console.log(`TAG: ${JSON.stringify(_t)}`);
          if (_t.show) {
            if (_t.description.trim() !== '') {
              const mc = getMappedCategory('zecat', _t.description.trim());
              if (mc !== 'not_found') {
                _tagsArray.push(mc);
              }
            }
            else {
              console.log('skipped');
            }
          }
        })
        _tagsArray = [... new Set(_tagsArray)];
        _tagsString = _tagsArray.join(';');

        _product.data.tags = _tagsString.replace(/,/g, '\u201a').replace(/;/g, ',');
        _product.data.tags = _product.data.tags == "" ? 'Otros' : _product.data.tags;

        // origin
        _product.data.metafields.push({ namespace: "custom", key: "origen", value: "Proveedor local" });
        // provider
        _product.data.metafields.push({ namespace: "custom", key: "proveedor", value: "ZECAT" });
        // brand
        let _brand = p.subattributes.find((el) => el.attribute_name == 'Marca') !== undefined ? p.subattributes.find((el) => el.attribute_name == 'Marca').name : 'Genérica';
        _product.data.metafields.push({ namespace: "custom", key: "brand", value: _brand });
        // _tecnica_de_aplicacion
        let _application_techniques = [];
        p.subattributes.forEach((el) => {
          if (el.attribute_name == 'Técnica de aplicación') {
            _application_techniques.push(el.name.trim().replace(',', '/'));
          }
        });
        _application_techniques = [... new Set(_application_techniques)];
        if (_application_techniques.length > 0) {
          _product.data.metafields.push({ namespace: 'custom', 'key': 'tecnica_de_aplicacion', value: JSON.stringify(_application_techniques) })
        }
        // Parent Category
        _product.data.metafields.push({ namespace: "custom", key: "product_type", value: JSON.stringify(["Merchandising en stock"]) });
        // Categories
        if (_tagsArray.length > 0) {
          _product.data.metafields.push({ namespace: 'custom', 'key': 'product_category', value: JSON.stringify(_tagsArray) });
        }
        if (_product.data.tags == 'Otros') {
          _product.data.metafields.push({ namespace: 'custom', 'key': 'product_category', value: JSON.stringify(['Otros']) });
        }
        products_list.push(_product);
      })
    })
    .then(() => {
      // writes proccesed json to file
      if (!fs.existsSync(datafilePath + processedDatafileName)) {
        writer = fs.writeFileSync(datafilePath + processedDatafileName, JSON.stringify(products_list));
      }

      // shopify client configuration
      const client = createAdminApiClient({
        storeDomain: process.env.SHOPIFY_STORE_DOMAIN,
        apiVersion: process.env.SHOPIFY_API_VERSION,
        accessToken: process.env.SHOPIFY_STORE_TOKEN,
        logger: (logContent) => {
          logger.info(JSON.stringify(logContent))
        },
        isTesting: true
      });


      products_list.forEach((product, index) => {
        if(index < 263) {
          return;
        }
        const jobId = crypto.randomUUID() + '_' + product.data.handle;
        const product_data = product.data;

        limiter.schedule({
          id: jobId
        }, upsertProduct, product_data, client).then((response) => {
          console.log(JSON.stringify(response));
        }).catch((err) => {
          console.log(err.message);
        });
      });
    }).
    catch((err) => {
      console.log(JSON.stringify(err));
    })
}



createProduct = (product_data, client) => {
  logger.info(`Start creation of ${product_data.handle}`);
  try {
    return client.request(createProductSetOperation, {
      variables: {
        productSet: product_data
      }
    });
  } catch (err) {
    logger.error(`Error creating ${product_data.handle}`);
    return null;
  }
}

upsertProduct = (product_data, client) => {
  logger.debug(`Start upsert of ${product_data.handle}`);
  try {
    client.request(upsertProductSetOperation, {
      variables: {
        productSet: product_data,
        identifier: {
          'handle': product_data.handle
        }
      }
    }).then((res) => {
      const { data, errors, extensions } = res;
      if (typeof errors !== 'undefined' && errors.length > 0) {
        logger.error("Error on client\n" + JSON.stringify(errors));
        return Promise.reject("Client error importing product " + product_data.handle);
      }
      if (hasPropertyRecursive(data, 'userErrors') && (data.productSet.userErrors.length > 0)) {
        logger.error("Error on product creation:" + product_data.handle + " \n" + JSON.stringify(data.productSet.userErrors));
        return Promise.reject("User error importing product " + product_data.handle);
      }
      logger.info(JSON.stringify(data.productSet));
      return Promise.resolve(`Product ${product_data.handle} upserted`);
    });
  } catch (err) {
    logger.error(`Error upserting ${product_data.handle}`);
    return new Promise((resolve, reject) => reject(`Error upserting ${product_data.handle}`));
  }
}


// Source - https://stackoverflow.com/a/71459391
// Posted by mwag, modified by community. See post 'Timeline' for change history
// Retrieved 2026-02-10, License - CC BY-SA 4.0

stripNonPrintableAndNormalize = (text, stripSurrogatesAndFormats) => {
  // strip control chars. optionally, keep surrogates and formats
  if (stripSurrogatesAndFormats) {
    text = text.replace(/\p{C}/gu, '');
  } else {
    text = text.replace(/\p{Cc}/gu, '');
    text = text.replace(/\p{Co}/gu, '');
    text = text.replace(/\p{Cn}/gu, '');
  }

  // other common tasks are to normalize newlines and other whitespace

  // normalize newline
  text = text.replace(/\n\r/g, '\n');
  text = text.replace(/\p{Zl}/gu, '\n');
  text = text.replace(/\p{Zp}/gu, '\n');

  // normalize space
  text = text.replace(/\p{Zs}/gu, ' ');

  return text;
}

getMappedCategory = (provider, category_name) => {
  const query = db.prepare('SELECT mapped_name FROM category_mapping WHERE provider = ? AND category_name = ?');
  const results = query.get(provider, category_name);
  if (results == undefined) {
    return 'not_found';
  }
  return results.mapped_name;
}

/**
 * 
 * Recursive object has property / safe version
 * 
 * Safe cross-version "hasOwn" check.
 * Uses Object.hasOwn if available, otherwise falls back to hasOwnProperty.call.
 * @param {Object} obj - The object to check.
 * @param {string} prop - The property name to check for.
 * @returns {boolean} - True if the property exists directly on the object.
 */
function safeHasOwn(obj, prop) {
  if (typeof Object.hasOwn === 'function') {
    return Object.hasOwn(obj, prop); // Modern ES2022+
  }
  return Object.prototype.hasOwnProperty.call(obj, prop); // Legacy fallback
}

/**
 * Recursively checks if a property exists in an object or nested objects/arrays.
 * @param {Object|Array} obj - The object or array to search.
 * @param {string} propName - The property name to look for.
 * @returns {boolean} - True if the property exists, false otherwise.
 */
function hasPropertyRecursive(obj, propName) {
  if (obj === null || typeof obj !== 'object') return false;
  if (typeof propName !== 'string' || !propName.trim()) {
    throw new Error("Property name must be a non-empty string.");
  }

  // Check current level
  if (safeHasOwn(obj, propName)) {
    return true;
  }

  // Recursively check nested objects/arrays
  for (const key in obj) {
    if (safeHasOwn(obj, key)) {
      const value = obj[key];
      if (typeof value === 'object' && value !== null) {
        if (hasPropertyRecursive(value, propName)) {
          return true;
        }
      }
    }
  }

  return false;
}
