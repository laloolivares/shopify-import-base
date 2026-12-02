// GraphQL documents used by the sync engine.

const PRODUCT_SET = `mutation syncProductSet($productSet: ProductSetInput!, $identifier: ProductSetIdentifiers) {
  productSet(input: $productSet, identifier: $identifier) {
    product {
      id
      handle
      status
      media(first: 250) {
        nodes { id status }
      }
      variants(first: 100) {
        nodes {
          id
          sku
          inventoryItem { id }
        }
      }
    }
    userErrors { code field message }
  }
}`;

const PRODUCT_UPDATE_STATUS = `mutation syncProductStatus($product: ProductUpdateInput!) {
  productUpdate(product: $product) {
    product { id status }
    userErrors { field message }
  }
}`;

const PRODUCT_DELETE = `mutation syncProductDelete($input: ProductDeleteInput!) {
  productDelete(input: $input) {
    deletedProductId
    userErrors { field message }
  }
}`;

// Reserves upload targets in Shopify's own storage for local image files (file imports).
const STAGED_UPLOADS_CREATE = `mutation syncStagedUploads($input: [StagedUploadInput!]!) {
  stagedUploadsCreate(input: $input) {
    stagedTargets {
      url
      resourceUrl
      parameters { name value }
    }
    userErrors { field message }
  }
}`;

// Current images of a product (CDN urls), captured before an import overwrites them so it can be rolled back.
const PRODUCT_MEDIA = `query syncProductMedia($id: ID!) {
  product(id: $id) {
    media(first: 250) {
      nodes {
        alt
        ... on MediaImage { image { url } }
      }
    }
  }
}`;

module.exports = { PRODUCT_SET, PRODUCT_UPDATE_STATUS, PRODUCT_DELETE, STAGED_UPLOADS_CREATE, PRODUCT_MEDIA };
