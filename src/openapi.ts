// OpenAPI 3.1 description of Agora's HTTP routes, served publicly at
// /.well-known/openapi.json. test/openapi.test.ts fails when a registered
// route is missing from it.
export const openApiDocument = {
  "openapi": "3.1.0",
  "info": {
    "title": "Agora",
    "version": "1",
    "description": "HTTP API of Agora: the MCP endpoint and file transfers for agents, Nebartva's grant callbacks, the library and artifact viewer, health, and this document."
  },
  "paths": {
    "/healthz": {
      "get": {
        "operationId": "getHealthz",
        "summary": "Health and repository status",
        "security": [],
        "responses": {
          "200": {
            "description": "Status.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/.well-known/openapi.json": {
      "get": {
        "operationId": "getWellKnownOpenapiJson",
        "summary": "This OpenAPI document",
        "security": [],
        "responses": {
          "200": {
            "description": "OpenAPI document.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/.well-known/nebartva/validate": {
      "post": {
        "operationId": "postWellKnownNebartvaValidate",
        "summary": "Nebartva grant validation callback",
        "security": [
          {
            "nebartvaCallback": []
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {}
          }
        },
        "responses": {
          "200": {
            "description": "Validation result.",
            "content": {
              "application/json": {}
            }
          },
          "400": {
            "description": "Unreadable request.",
            "content": {
              "application/json": {}
            }
          },
          "401": {
            "description": "Missing or invalid validation credential.",
            "content": {
              "application/json": {}
            }
          },
          "413": {
            "description": "Body over 64 KiB.",
            "content": {
              "application/json": {}
            }
          },
          "404": {
            "description": "Nebartva is not configured.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/.well-known/nebartva/revocations": {
      "post": {
        "operationId": "postWellKnownNebartvaRevocations",
        "summary": "Nebartva grant revocation push",
        "security": [
          {
            "nebartvaCallback": []
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {}
          }
        },
        "responses": {
          "204": {
            "description": "Revocation acknowledged."
          },
          "400": {
            "description": "Invalid revocation.",
            "content": {
              "application/json": {}
            }
          },
          "401": {
            "description": "Missing or invalid validation credential.",
            "content": {
              "application/json": {}
            }
          },
          "413": {
            "description": "Body too large."
          }
        }
      }
    },
    "/mcp": {
      "post": {
        "operationId": "postMcp",
        "summary": "MCP endpoint",
        "description": "Stateless streamable-HTTP MCP endpoint for publishing and managing artifacts.",
        "security": [
          {
            "agentToken": []
          },
          {
            "nebartvaAttestation": []
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {}
          }
        },
        "responses": {
          "200": {
            "description": "JSON-RPC response.",
            "content": {
              "application/json": {}
            }
          },
          "400": {
            "description": "Parse error.",
            "content": {
              "application/json": {}
            }
          },
          "401": {
            "description": "Unauthorized.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/mcp/transfers/{transfer_id}/content": {
      "get": {
        "operationId": "getMcpTransfersByTransferIdContent",
        "summary": "Download transfer content",
        "security": [
          {
            "nebartvaAttestation": []
          }
        ],
        "parameters": [
          {
            "name": "transfer_id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "Content.",
            "content": {
              "application/octet-stream": {}
            }
          },
          "401": {
            "description": "Authentication required.",
            "content": {
              "application/json": {}
            }
          },
          "404": {
            "description": "Transfer not found.",
            "content": {
              "application/json": {}
            }
          }
        }
      },
      "put": {
        "operationId": "putMcpTransfersByTransferIdContent",
        "summary": "Upload transfer content",
        "security": [
          {
            "nebartvaAttestation": []
          }
        ],
        "parameters": [
          {
            "name": "transfer_id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/octet-stream": {}
          }
        },
        "responses": {
          "201": {
            "description": "Upload state.",
            "content": {
              "application/json": {}
            }
          },
          "401": {
            "description": "Authentication required.",
            "content": {
              "application/json": {}
            }
          },
          "404": {
            "description": "Transfer not found.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/mcp/transfers/{transfer_id}/chunks/{index}": {
      "put": {
        "operationId": "putMcpTransfersByTransferIdChunksByIndex",
        "summary": "Upload one transfer chunk",
        "security": [
          {
            "nebartvaAttestation": []
          }
        ],
        "parameters": [
          {
            "name": "transfer_id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "index",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/octet-stream": {}
          }
        },
        "responses": {
          "201": {
            "description": "Upload state.",
            "content": {
              "application/json": {}
            }
          },
          "401": {
            "description": "Authentication required.",
            "content": {
              "application/json": {}
            }
          },
          "404": {
            "description": "Transfer not found.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/mcp/transfers/{transfer_id}/complete": {
      "post": {
        "operationId": "postMcpTransfersByTransferIdComplete",
        "summary": "Complete an upload",
        "security": [
          {
            "nebartvaAttestation": []
          }
        ],
        "parameters": [
          {
            "name": "transfer_id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "Transfer state.",
            "content": {
              "application/json": {}
            }
          },
          "401": {
            "description": "Authentication required.",
            "content": {
              "application/json": {}
            }
          },
          "404": {
            "description": "Transfer not found.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/upload": {
      "post": {
        "operationId": "postUpload",
        "summary": "Legacy staged upload",
        "security": [
          {
            "agentToken": []
          },
          {
            "nebartvaAttestation": []
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/octet-stream": {}
          }
        },
        "responses": {
          "200": {
            "description": "Staged upload handle.",
            "content": {
              "application/json": {}
            }
          },
          "400": {
            "description": "Empty upload body.",
            "content": {
              "application/json": {}
            }
          },
          "401": {
            "description": "Unauthorized.",
            "content": {
              "application/json": {}
            }
          },
          "410": {
            "description": "Retired when Nebartva file transfers are enabled; use files_prepare_upload.",
            "content": {
              "application/json": {}
            }
          },
          "413": {
            "description": "Upload too large.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/library": {
      "get": {
        "operationId": "getLibrary",
        "summary": "Knowledge library",
        "security": [
          {
            "browserSession": []
          },
          {
            "agentToken": []
          }
        ],
        "responses": {
          "200": {
            "description": "Page.",
            "content": {
              "text/html": {}
            }
          },
          "401": {
            "description": "Unauthorized.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/api/csrf": {
      "get": {
        "operationId": "getApiCsrf",
        "summary": "Issue a CSRF token for the current human session",
        "description": "Returns a token bound to this origin and the verified human's issuer, subject and login session, valid for about an hour and until Agora restarts. Send it as X-CSRF-Token on the next browser write; fetch a fresh one before each write.",
        "security": [
          {
            "browserSession": []
          }
        ],
        "responses": {
          "200": {
            "description": "CSRF token.",
            "content": {
              "application/json": {}
            }
          },
          "401": {
            "description": "Unauthorized.",
            "content": {
              "application/json": {}
            }
          },
          "403": {
            "description": "Not a gateway-verified human in an allowed group.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/api/organization": {
      "post": {
        "operationId": "postApiOrganization",
        "summary": "Organize artifacts in the library",
        "security": [
          {
            "browserSession": []
          }
        ],
        "parameters": [
          {
            "name": "X-CSRF-Token",
            "in": "header",
            "required": true,
            "description": "Token from GET /api/csrf for this human session.",
            "schema": {
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {}
          }
        },
        "responses": {
          "200": {
            "description": "Updated organization.",
            "content": {
              "application/json": {}
            }
          },
          "400": {
            "description": "Invalid request.",
            "content": {
              "application/json": {}
            }
          },
          "401": {
            "description": "Unauthorized.",
            "content": {
              "application/json": {}
            }
          },
          "403": {
            "description": "Not in an allowed group, not a same-origin human request, or csrf_token_invalid (missing, expired, or bound to another session).",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/assets/{path}": {
      "get": {
        "operationId": "getAssetsByPath",
        "summary": "Static asset",
        "security": [
          {
            "browserSession": []
          },
          {
            "agentToken": []
          }
        ],
        "parameters": [
          {
            "name": "path",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "Asset."
          },
          "404": {
            "description": "Not found."
          }
        }
      }
    },
    "/": {
      "get": {
        "operationId": "getDashboard",
        "summary": "Dashboard",
        "security": [
          {
            "browserSession": []
          },
          {
            "agentToken": []
          }
        ],
        "responses": {
          "200": {
            "description": "Page.",
            "content": {
              "text/html": {}
            }
          },
          "401": {
            "description": "Unauthorized.",
            "content": {
              "application/json": {}
            }
          }
        }
      }
    },
    "/favicon.ico": {
      "get": {
        "operationId": "getFaviconIco",
        "summary": "Redirect to the favicon asset",
        "security": [
          {
            "browserSession": []
          },
          {
            "agentToken": []
          }
        ],
        "responses": {
          "302": {
            "description": "Redirect."
          }
        }
      }
    },
    "/robots.txt": {
      "get": {
        "operationId": "getRobotsTxt",
        "summary": "Robots policy",
        "security": [
          {
            "browserSession": []
          },
          {
            "agentToken": []
          }
        ],
        "responses": {
          "200": {
            "description": "Robots policy.",
            "content": {
              "text/plain": {}
            }
          }
        }
      }
    },
    "/{project}/gallery/{gallery}/download.zip": {
      "get": {
        "operationId": "getByProjectGalleryByGalleryDownloadZip",
        "summary": "Download a gallery as a zip",
        "security": [
          {
            "browserSession": []
          },
          {
            "agentToken": []
          }
        ],
        "parameters": [
          {
            "name": "project",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "gallery",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "Archive.",
            "content": {
              "application/zip": {}
            }
          },
          "404": {
            "description": "Not found.",
            "content": {
              "text/html": {}
            }
          }
        }
      }
    },
    "/{project}/gallery/{gallery}": {
      "get": {
        "operationId": "getByProjectGalleryByGallery",
        "summary": "View a gallery",
        "security": [
          {
            "browserSession": []
          },
          {
            "agentToken": []
          }
        ],
        "parameters": [
          {
            "name": "project",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "gallery",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "Page.",
            "content": {
              "text/html": {}
            }
          },
          "404": {
            "description": "Not found.",
            "content": {
              "text/html": {}
            }
          }
        }
      }
    },
    "/{project}/{name}": {
      "get": {
        "operationId": "getByProjectByName",
        "summary": "View an artifact",
        "security": [
          {
            "browserSession": []
          },
          {
            "agentToken": []
          }
        ],
        "parameters": [
          {
            "name": "project",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "name",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "Artifact page or content."
          },
          "404": {
            "description": "Not found.",
            "content": {
              "text/html": {}
            }
          }
        }
      }
    },
    "/{project}/{name}/{path}": {
      "get": {
        "operationId": "getByProjectByNameByPath",
        "summary": "Read a file of an artifact or static site",
        "security": [
          {
            "browserSession": []
          },
          {
            "agentToken": []
          }
        ],
        "parameters": [
          {
            "name": "project",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "name",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "path",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "File."
          },
          "404": {
            "description": "Not found.",
            "content": {
              "text/html": {}
            }
          }
        }
      }
    }
  },
  "components": {
    "securitySchemes": {
      "agentToken": {
        "type": "http",
        "scheme": "bearer",
        "description": "Configured agent token."
      },
      "nebartvaAttestation": {
        "type": "apiKey",
        "in": "header",
        "name": "Nebartva-Request",
        "description": "Nebartva request attestation."
      },
      "nebartvaCallback": {
        "type": "http",
        "scheme": "bearer",
        "description": "Nebartva validation callback credential."
      },
      "browserSession": {
        "type": "apiKey",
        "in": "header",
        "name": "Remote-User",
        "description": "Human identity verified by the forward-auth gateway (OIDC session): Remote-Kind human, Remote-Issuer, Remote-User, Remote-Session and Remote-Groups, honored only from the trusted proxy. 401 authentication_required without a verified identity; 403 group_not_allowed outside the configured groups."
      }
    }
  }
} as const;
