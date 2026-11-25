/**
 * @fileoverview API Versioning & Compatibility Layer
 * @module lib/apiVersion
 */

const API_VERSIONS = {
  v1: {
    basePath: '/api/v1',
    sunsetDate: null,
    status: 'current'
  }
};

const currentVersion = 'v1';

function getVersion(req) {
  const accept = req.headers['accept'];
  const apiVersion = req.headers['api-version'];

  if (apiVersion && API_VERSIONS[apiVersion]) {
    return apiVersion;
  }

  if (accept && accept.includes('application/vnd.blnq')) {
    const match = accept.match(/version=v?(\d+)/);
    if (match && API_VERSIONS[`v${match[1]}`]) {
      return `v${match[1]}`;
    }
  }

  return currentVersion;
}

function versionMiddleware(req, res, next) {
  req.apiVersion = getVersion(req);
  res.setHeader('API-Version', req.apiVersion);
  next();
}

function isCurrentVersion(version) {
  return version === currentVersion;
}

function isDeprecated(version) {
  const v = API_VERSIONS[version];
  return v && v.status === 'deprecated';
}

function getSunsetDate(version) {
  const v = API_VERSIONS[version];
  return v?.sunsetDate || null;
}

function responseWrapper(data, meta = {}) {
  return {
    data,
    meta: {
      version: currentVersion,
      timestamp: new Date().toISOString(),
      ...meta
    }
  };
}

function errorResponse(message, code = 'ERROR', details = null) {
  return {
    error: {
      message,
      code,
      ...(details && { details }),
      version: currentVersion,
      timestamp: new Date().toISOString()
    }
  };
}

function paginatedResponse(items, pagination = {}) {
  return responseWrapper(items, {
    pagination: {
      page: pagination.page || 1,
      limit: pagination.limit || 20,
      total: pagination.total || items.length,
      hasMore: (pagination.page || 1) * (pagination.limit || 20) < (pagination.total || items.length)
    }
  });
}

function deprecationWarningHeader(version) {
  return `API version ${version} is deprecated. Please upgrade to ${currentVersion}.`;
}

function sunsetHeader(version) {
  const date = getSunsetDate(version);
  if (!date) return null;
  return `Sunset date: ${date}. API access will cease after this date.`;
}

function apiVersionHandler(req, res, next) {
  const version = req.apiVersion;

  if (isDeprecated(version)) {
    res.setHeader('Deprecation', 'true');
    res.setHeader('Warning', deprecationWarningHeader(version));
  }

  if (getSunsetDate(version)) {
    res.setHeader('Sunset', sunsetHeader(version));
  }

  if (version !== currentVersion) {
    res.setHeader('API-Version', currentVersion);
  }

  next();
}

module.exports = {
  currentVersion,
  API_VERSIONS,
  getVersion,
  versionMiddleware,
  isCurrentVersion,
  isDeprecated,
  getSunsetDate,
  responseWrapper,
  errorResponse,
  paginatedResponse,
  deprecationWarningHeader,
  sunsetHeader,
  apiVersionHandler
};
