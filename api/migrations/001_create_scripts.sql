-- =============================================================================
-- BLNQ SCRIPTS TABLE
-- =============================================================================
--
-- PURPOSE:
--   This table stores a PUBLIC LIBRARY of Python scripts that anyone can
--   submit, browse, and study. The key feature is AI safety review before
--   any script can be executed.
--
-- WHY PUBLIC?
--   Transparency is a core value. If scripts are hidden, how can the
--   community audit them for safety? By making everything public, both
--   humans AND AIs can study the code and flag problems.
--
-- THE SAFETY FLOW:
--   1. Script submitted → status = 'pending'
--   2. AI reviews it → status becomes 'approved', 'rejected', or 'review'
--   3. Only 'approved' scripts can be executed
--
-- FUTURE:
--   When execution is enabled, workers on hivv.org, xyzo.org, etc. will
--   be able to pick up approved scripts and run them on the distributed
--   compute collective.
--
-- =============================================================================

-- Drop and recreate for clean setup during development
-- In production, you'd want proper migration handling!
DROP TABLE IF EXISTS scripts;

CREATE TABLE scripts (
  -- Unique identifier (format: scr_xxxxxxxxxxxxxxxx)
  id VARCHAR(32) PRIMARY KEY,

  -- Script metadata
  name VARCHAR(255) NOT NULL,           -- Display name
  description TEXT,                     -- What the script does
  code TEXT NOT NULL,                   -- The actual code (max ~100KB enforced in app)
  language VARCHAR(32) DEFAULT 'python', -- Programming language

  -- Ownership (optional - scripts can be submitted by logged-in users)
  username VARCHAR(128),                -- Display name of owner
  user_id VARCHAR(64),                  -- Internal user ID from auth system

  -- Visibility
  -- TRUE by default - ALL scripts are public for auditing!
  is_public BOOLEAN DEFAULT true,

  -- Execution status
  -- Can this script actually run? Only AI-approved scripts can execute.
  is_executable BOOLEAN DEFAULT false,

  -- AI Safety Review
  -- Every script gets reviewed by AI before it can run
  ai_study_result TEXT,                 -- Full AI analysis JSON
  ai_study_status VARCHAR(32) DEFAULT 'pending',  -- pending|studying|approved|rejected|review
  ai_study_at TIMESTAMP,                -- When AI reviewed it

  -- Timestamps
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Indexes for common queries

-- Find all public scripts (most common query)
CREATE INDEX idx_scripts_public ON scripts(is_public) WHERE is_public = true;

-- Find scripts by owner
CREATE INDEX idx_scripts_user ON scripts(user_id);

-- Find scripts by name (for searching)
CREATE INDEX idx_scripts_name ON scripts(name);

-- Comment explaining the table's purpose
COMMENT ON TABLE scripts IS '
  Public script library with AI safety review.
  - Scripts are PUBLIC by default for transparency
  - AI review is REQUIRED before execution
  - Anyone can browse and audit scripts
  - See /api/routes/scripts.js for the full safety flow
';

-- =============================================================================
-- USEFUL QUERIES
-- =============================================================================

-- List all approved (safe to run) scripts:
-- SELECT * FROM scripts WHERE ai_study_status = 'approved';

-- List all scripts pending review:
-- SELECT * FROM scripts WHERE ai_study_status = 'pending';

-- Find all scripts by a user:
-- SELECT * FROM scripts WHERE username = 'someuser';

-- Count scripts by status:
-- SELECT ai_study_status, COUNT(*) FROM scripts GROUP BY ai_study_status;
