import axios from 'axios';
const bottleneck = require('bottleneck');
const crypto = require('crypto');
const { DateTime } = require('luxon');
const fs = require('fs');
const tmp = require('tmp');
const { error } = require('console');

//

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