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
const datafilePath = `./data/promoimport/${formattedDate}/`;
const dataFileName = process.env.PROMOIMPORT_ENDPOINT.replaceAll('/', '-') + '-page-1.json';
const processedDatafileName = `${process.env.PROMOIMPORT_ENDPOINT.replaceAll('/', '-')}-proccessed-data.json`;
var slugify = require('voca/slugify');
const { type } = require('os');
const { createAdminApiClient } = require('@shopify/admin-api-client');
const winston = require("winston");
const { default: Bottleneck } = require('bottleneck');
const { json } = require('stream/consumers');
const { isString } = require('voca');

const logger = winston.createLogger({
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json()
    ),
    transports: [
        // new winston.transports.Console(),
        new winston.transports.File({ filename: `./data/promoimport/import-log-${formattedDate4Log}.log` })
    ]
});

// limiter

const limiter = new Bottleneck({
    maxConcurrent: 1,
    minTime: 6000
});

limiter.on('failed', async (error, jobInfo) => {
    console.error(`Request failed: ${error.message}`);
    console.error(`Request failed: ${JSON.stringify(jobInfo)}`);
})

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

let datafileExists = fs.existsSync(datafilePath + dataFileName);
let currentPage = 1;
let totalPages = 9999;
let productsCount = 0;

if (!datafileExists) {

    fs.mkdirSync(datafilePath, { recursive: true });

    const response = axios.get(`${process.env.PROMOIMPORT_API_BASE_URL}${process.env.PROMOIMPORT_ENDPOINT}?type=json&token=${process.env.PROMOIMPORT_API_TOKEN}`, {
        transformResponse: res => res,
        responseType: 'stream'
    })

    response.then(
        res => {
            writer = fs.createWriteStream(datafilePath + dataFileName);
            res.data.pipe(writer);
            return new Promise((resolve, reject) => {
                writer.on('finish', resolve);
                writer.on('error', reject);
            })
        }
    ).catch((err) => {
        console.log('Error downloading promoimport product data: \n' + JSON.stringify(err));
        process.exit();
    })
} else {
    console.log('Processed products file already exists');
    fsExtra.readJSON(datafilePath + dataFileName)
        .then((jsonData) => {
            const products = jsonData;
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
                let product_name = JSON.stringify(p.titulo).replace(/[^\p{L}\p{N}\s]/gu, '');
                _product.data.title = product_name;
                // _product.data.sku = 'ssr-' + p.external_id;
                _product.data.handle = slugify(p.sku + '-' + product_name).toLowerCase();
                _product.data.descriptionHtml = stripNonPrintableAndNormalize(p.descripcion.replace(/\r?\n|\r/g, '<br>'), true);
                _product.data.vendor = "NOVAPROMO";
                _product.data.status = "ACTIVE";
                // variants
                let _options_names = new Array();
                let _options_values = new Array();
                // images
                let _images = new Array();
                // featured image
                _images.push({
                    contentType: 'IMAGE',
                    alt: `${product_name}`.trim(),
                    originalSource: p.fotoPrincipal
                });
                const images = p.images;
                images.forEach((image, index) => {
                    _images.push({
                        contentType: 'IMAGE',
                        alt: `${product_name} (${index + 2})`.trim(),
                        originalSource: normalizeInternationalURL(image.src)
                    })
                });
                let _variants_inventory_update = new Array();
                const variants = p.atributos;
                // console.log(`Variants ${variants.length} : ${JSON.stringify(variants)}`);
                if (variants.length > 0) {
                    // console.log(`More than 1 variant`);
                    variants.forEach((v, idx) => {
                        let _variant = {};
                        _variant.price = parseFloat(p.precio);
                        _variant.compareAtPrice = null;
                        _variant.sku = slugify('prim-' + p.sku + (v.value ? '-' + v.value : '') + '-' + (idx + 1)).toLowerCase();
                        _variant.optionValues = new Array();
                        _variant.inventoryQuantities = new Array();
                        _variant.inventoryPolicy = 'DENY';
                        let _inventory_item_update = {};
                        _inventory_item_update.tracked = true;
                        if (typeof v.value !== 'undefined' && v.value !== "") {
                            _variant.optionValues.push({
                                'optionName': "Color",
                                'name': v.value.trim().replaceAll('+', 'y')
                            });
                            _options_names.push("Color");
                            _options_values.push(`Color:${v.value.trim().replaceAll('+', 'y')}`)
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
                // media
                // console.log('media');
                _product.data.files = _images;
                // Options
                // console.log('options');

                _options_names = [...new Set(_options_names)];

                // console.log('options --- names');
                // console.log(JSON.stringify(_options_names));

                _options_values = [...new Set(_options_values)];

                // console.log('options --- values');
                // console.log(JSON.stringify(_options_values));
                _options_names.forEach((o, i) => {
                    // console.log(`${o} ---- ${i}`);
                    let _tmpOption = {};
                    _tmpOption.name = o;
                    _tmpOption.position = i + 1;
                    _tmpOption.values = null;
                    let _optionValuesTmp = [];
                    _options_values.forEach((_v, _i) => {
                        if (_v.indexOf(o + ':') !== -1) {
                            // console.log('found');
                            _optionValuesTmp.push({ "name": _v.replaceAll(o + ':', '').trim() });
                            // console.log(`${JSON.stringify(_optionValuesTmp)}`);
                        }
                    });
                    _tmpOption.values = _optionValuesTmp;
                    _product.data.productOptions.push(_tmpOption);
                });

                // tags
                // console.log(`categories`);
                _tags = p.categorias;
                _tagsArray = new Array();
                _tagsString = '';
                if (_tags.length === 0) {
                    _tagsString = 'Sin categorizar'
                } else {
                    _tags.forEach((_t, _i) => {
                        // if (_t.show) {
                        _tagsArray.push(_t.value.trim());
                        // }
                    });
                    _tagsString = _tagsArray.join(',');
                }
                _product.data.tags = _tagsString;
                // console.log(`categories: ${_product.data.tags}`);
                // origin
                _product.data.metafields.push({ namespace: "custom", key: "origen", value: "Proveedor local" });
                // provider
                _product.data.metafields.push({ namespace: "custom", key: "proveedor", value: "PROMOIMPORT" });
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
                    logger.info(`Client log entry: ${JSON.stringify(logContent)}`)
                },
                isTesting: true
            });
            products_list.forEach((product, index) => {
                // console.log(`${index} --- ${product.data.handle}`);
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
            if ((typeof data.productSet !== 'undefined') && (typeof data.productSet.userErrors !== 'undefined') && (data.productSet.userErrors.length > 0)) {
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

getProductsData = async (page_number, products_list) => {
    // // console.log(`Retreiving page ${page_number}`);
    try {
        const response = await axios.get(process.env.STOCKSUR_API_BASE_URL + process.env.STOCKSUR_ENDPOINT + `?auth_token=${process.env.STOCKSUR_API_TOKEN}&page_number=${page_number}`, {
            // transformResponse: res => res,
            responseType: 'json'
        }).then((res) => {
            products_list[page_number] = res.data.products;
            return;
        })
    } catch (err) {
        logger.error(`Error retrieving page ${page_number}`)
        return new Promise((resolve, reject) => reject(`Error retrieving page ${page_number}`));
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

// Function to normalize a URL with international characters
function normalizeInternationalURL(inputUrl) {
    try {
        // Parse the URL
        const urlObj = new URL(inputUrl);

        // Encode path, query, and hash to ensure valid URL format
        urlObj.pathname = encodeURI(decodeURI(urlObj.pathname));
        urlObj.search = encodeURI(decodeURI(urlObj.search));
        urlObj.hash = encodeURI(decodeURI(urlObj.hash));

        // Return the normalized URL string
        return urlObj.toString();
    } catch (err) {
        console.error("Invalid URL:", err.message);
        return null;
    }
}
