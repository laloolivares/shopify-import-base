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

module.exports = { PRODUCT_SET, PRODUCT_UPDATE_STATUS, PRODUCT_DELETE };
