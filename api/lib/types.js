/**
 * @fileoverview Shared type definitions and validation schemas for BLNQ API
 * @module lib/types
 */

/**
 * @typedef {Object} User
 * @property {string} id - Unique user identifier (e.g., "google_123", "local_abc")
 * @property {string} provider - Auth provider: "google", "github", "facebook", "local"
 * @property {string|null} email - User's email address
 * @property {string|null} name - Display name
 * @property {string|null} avatar - Profile picture URL
 * @property {string|null} password_hash - Hashed password (local auth only)
 * @property {number} created_at - Account creation timestamp
 */

/**
 * @typedef {Object} Submission
 * @property {string} id - Unique submission ID (e.g., "sub_abc123")
 * @property {string} user_id - Author's user ID
 * @property {string|null} user_name - Author's display name
 * @property {string|null} user_avatar - Author's avatar URL
 * @property {string} name - Tool name
 * @property {string} url - Tool URL
 * @property {string} tagline - Short description
 * @property {string} category - Category name
 * @property {string} description - Full description
 * @property {string} status - "pending", "approved", "rejected"
 * @property {number} upvotes - Upvote count
 * @property {number} downvotes - Downvote count
 * @property {string} created_at - Creation timestamp
 */

/**
 * @typedef {Object} Edit
 * @property {string} id - Unique edit ID (e.g., "edit_abc123")
 * @property {string} tool_id - ID of tool being edited
 * @property {string} user_id - Editor's user ID
 * @property {string|null} user_name - Editor's display name
 * @property {Object} changes - JSON object of field changes
 * @property {Object} previous_values - JSON object of original values
 * @property {Object} new_values - JSON object of new values
 * @property {string} reason - Reason for edit
 * @property {string} status - "pending", "approved", "rejected"
 * @property {string} created_at - Creation timestamp
 */

/**
 * @typedef {Object} UserFile
 * @property {string} id - Unique file ID (e.g., "uf_abc123")
 * @property {string} user_id - Owner's user ID
 * @property {string} username - Owner's username
 * @property {string} filename - Stored filename (with unique prefix)
 * @property {string} original_name - Original uploaded filename
 * @property {string} path - Relative path for storage
 * @property {number} size_bytes - File size in bytes
 * @property {string|null} mime_type - MIME type
 * @property {boolean} is_public - Whether file is publicly accessible
 * @property {string} created_at - Upload timestamp
 * @property {string|null} updated_at - Last modification timestamp
 */

/**
 * @typedef {Object} QuickUpload
 * @property {string} id - Unique upload ID (e.g., "qu_abc123")
 * @property {string} ip_address - Uploader's IP address
 * @property {string} filename - Stored filename
 * @property {string} original_name - Original filename
 * @property {number} file_size - File size in bytes
 * @property {string} created_at - Upload timestamp
 * @property {string} expires_at - Expiration timestamp
 */

/**
 * @typedef {Object} StudyPost
 * @property {string} id - Unique post ID (e.g., "sp_abc123")
 * @property {string} study_key - Composite key: "username/filename"
 * @property {string|null} parent_id - Parent post ID for replies
 * @property {string|null} author - Author name or "Anonymous"
 * @property {string} content - Post content
 * @property {string} created_at - Creation timestamp
 */

/**
 * @typedef {Object} GraphNode
 * @property {string} id - Unique node ID (e.g., "user_abc", "file_xyz")
 * @property {string} type - Node type: "user", "submission", "file", "ai_study", "category", "ai_entity"
 * @property {string} label - Display label
 * @property {string} [subtitle] - Optional subtitle
 * @property {Object} [metadata] - Additional node data
 * @property {number} [weight] - Importance score (0-1)
 * @property {string} [createdAt] - Creation timestamp
 * @property {string} [updatedAt] - Last update timestamp
 */

/**
 * @typedef {Object} GraphEdge
 * @property {string} id - Unique edge ID
 * @property {string} source - Source node ID
 * @property {string} target - Target node ID
 * @property {string} type - Relationship type
 * @property {number} [weight] - Edge weight
 */

/**
 * @typedef {Object} SemanticTriple
 * @property {string} id - UUID
 * @property {string} file_id - Associated file ID
 * @property {string} file_type - Type: "quick_upload", "user_file"
 * @property {string} subject - Subject of the triple
 * @property {string} predicate - Predicate/relation
 * @property {string} object - Object of the triple
 * @property {string} source - "metadata" or "ai"
 * @property {number|null} confidence - AI confidence score (0-1)
 * @property {string|null} triple_type - Type classification
 * @property {string} created_at - Creation timestamp
 */

/**
 * @typedef {Object} ApiResponse
 * @property {boolean} [success] - Success flag
 * @property {string} [error] - Error message
 * @property {*} [data] - Response data
 */

/**
 * @typedef {Object} PaginationParams
 * @property {number} [limit=20] - Max items to return
 * @property {number} [offset=0] - Items to skip
 */

/**
 * Validation schemas for API endpoints
 */
const SCHEMAS = {
  submission: {
    required: ['name', 'url', 'category'],
    optional: ['tagline', 'description'],
    maxLengths: {
      name: 255,
      url: 500,
      tagline: 255,
      category: 100,
      description: 5000
    }
  },
  edit: {
    required: ['toolId', 'changes'],
    optional: ['reason'],
    allowedFields: ['name', 'url', 'tagline', 'description', 'category', 'tags', 'icon']
  },
  register: {
    required: ['email', 'password'],
    optional: ['name'],
    passwordMinLength: 8
  },
  login: {
    required: ['email', 'password']
  },
  vote: {
    allowedTypes: ['up', 'down', null]
  }
};

/**
 * Validates an email address
 * @param {string} email
 * @returns {boolean}
 */
function isValidEmail(email) {
  if (!email || typeof email !== 'string') return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 255;
}

/**
 * Validates a URL
 * @param {string} url
 * @returns {boolean}
 */
function isValidUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates submission input
 * @param {Object} data
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateSubmission(data) {
  const errors = [];
  const s = SCHEMAS.submission;

  if (!data.name || typeof data.name !== 'string' || data.name.trim().length === 0) {
    errors.push('Name is required');
  } else if (data.name.length > s.maxLengths.name) {
    errors.push(`Name must be under ${s.maxLengths.name} characters`);
  }

  if (!data.url) {
    errors.push('URL is required');
  } else if (!isValidUrl(data.url)) {
    errors.push('Invalid URL format');
  }

  if (!data.category || typeof data.category !== 'string' || data.category.trim().length === 0) {
    errors.push('Category is required');
  }

  if (data.tagline && data.tagline.length > s.maxLengths.tagline) {
    errors.push(`Tagline must be under ${s.maxLengths.tagline} characters`);
  }

  if (data.description && data.description.length > s.maxLengths.description) {
    errors.push(`Description must be under ${s.maxLengths.description} characters`);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validates edit input
 * @param {Object} data
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateEdit(data) {
  const errors = [];
  const s = SCHEMAS.edit;

  if (!data.toolId || typeof data.toolId !== 'string') {
    errors.push('toolId is required');
  }

  if (!data.changes || typeof data.changes !== 'object') {
    errors.push('changes is required and must be an object');
  } else {
    const changeKeys = Object.keys(data.changes);
    const validKeys = changeKeys.filter(k => s.allowedFields.includes(k));
    if (validKeys.length === 0) {
      errors.push(`At least one valid field must be changed: ${s.allowedFields.join(', ')}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validates registration input
 * @param {Object} data
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateRegister(data) {
  const errors = [];
  const s = SCHEMAS.register;

  if (!data.email || !isValidEmail(data.email)) {
    errors.push('Valid email is required');
  }

  if (!data.password || typeof data.password !== 'string') {
    errors.push('Password is required');
  } else if (data.password.length < s.passwordMinLength) {
    errors.push(`Password must be at least ${s.passwordMinLength} characters`);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Sanitizes a string for safe use
 * @param {string} str
 * @returns {string}
 */
function sanitizeString(str) {
  if (!str || typeof str !== 'string') return '';
  return str.trim().slice(0, 10000);
}

module.exports = {
  SCHEMAS,
  isValidEmail,
  isValidUrl,
  validateSubmission,
  validateEdit,
  validateRegister,
  sanitizeString
};
