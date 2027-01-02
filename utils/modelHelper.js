const path = require("path");
const fs = require("fs");
const { getUserToken } = require("../service/auth");
const {
  getPublicAssetBaseUrl,
  normalizePublicUploadUrl,
} = require("./basePath");
const {
  buildProductThumbnailFields,
  enforceProductImageOriginalPolicy,
} = require("./productImageThumbnail");
/**
 * Generate URL-friendly slug from text
 * @param {string} text - The text to convert to slug
 * @returns {string} The generated slug
 *
 * Usage examples:
 * - generateSlug("Product Name") => "product-name"
 * - generateSlug("iPhone 15 Pro Max!!!") => "iphone-15-pro-max"
 * - generateSlug("Gaming Laptop 2024") => "gaming-laptop-2024"
 */
const generateSlug = (text) => {
  if (!text) return "";
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-") // Replace spaces with -
    .replace(/[^\w\-]+/g, "") // Remove all non-word chars
    .replace(/\-\-+/g, "-") // Replace multiple - with single -
    .replace(/^-+/, "") // Trim - from start of text
    .replace(/-+$/, ""); // Trim - from end of text
};

/** Errors with numeric `statusCode` or `status` (400–599) map to API JSON instead of generic 500 internal. */
function responseFromExplicitHttpError(error) {
  const code = error?.statusCode ?? error?.status;
  if (typeof code !== "number" || code < 400 || code >= 600) return null;
  const msg =
    (
      error &&
      typeof error.message === "string" &&
      error.message.trim().length > 0
    ) ?
      error.message.trim()
    : "Request failed";
  const det = error.details;
  return {
    success: false,
    status: code,
    error: msg,
    details:
      det !== undefined ? det
      : process.env.NODE_ENV === "development" && error.stack ?
        `${msg}\n${error.stack}`
      : msg,
    type:
      typeof error.responseType === "string" ?
        error.responseType
      : "application",
  };
}

/** Turn Mongoose / string validation entries into `{ field, message }` + human `message` for API clients. */
function normalizeValidationDetailEntry(err) {
  if (typeof err === "string") {
    return { field: null, message: err.trim() };
  }
  if (err && typeof err === "object") {
    const field = err.path ?? err.field ?? null;
    const message = String(err.message ?? err).trim();
    return { field, message };
  }
  return { field: null, message: String(err ?? "").trim() };
}

function buildValidationFailurePayload(
  errorOrEntries,
  headline = "Validation failed",
) {
  const entries =
    Array.isArray(errorOrEntries) ?
      errorOrEntries.map(normalizeValidationDetailEntry)
    : Object.values(errorOrEntries?.errors || {}).map((err) =>
        normalizeValidationDetailEntry({
          field: err.path,
          message: err.message,
        }),
      );
  const message = entries
    .map((e) => (e.field ? `${e.field}: ${e.message}` : e.message))
    .filter(Boolean)
    .join("; ");
  return {
    success: false,
    status: 400,
    error: headline,
    message: message || headline,
    details: entries,
    type: "validation",
  };
}

function buildMissingFieldsPayload(missingFields, requiredFields, received) {
  const message = `Missing required fields: ${missingFields.join(", ")}`;
  return {
    success: false,
    status: 400,
    error: "Missing required fields",
    message,
    required: requiredFields,
    missing: missingFields,
    received,
    type: "validation",
  };
}

/** Remove `password` from nested objects (e.g. populated `user_id`) before API JSON. */
function stripPasswordFieldsDeep(value) {
  if (value == null) return;
  if (typeof value !== "object") return;
  if (value instanceof Date || Buffer.isBuffer(value)) return;
  if (
    value._bsontype === "ObjectId" ||
    value.constructor?.name === "ObjectId"
  ) {
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      stripPasswordFieldsDeep(item);
    }
    return;
  }

  if (Object.prototype.hasOwnProperty.call(value, "password")) {
    delete value.password;
  }
  for (const key of Object.keys(value)) {
    const v = value[key];
    if (v && typeof v === "object") {
      stripPasswordFieldsDeep(v);
    }
  }
}

/**
 * Get the controller name from the calling file
 * @returns {string} The controller name
 */
const getControllerName = () => {
  // Get the calling file name from stack trace
  const stack = new Error().stack;
  const lines = stack.split("\n");

  // console.log("🔍 Stack trace for controller detection:");
  lines.forEach((line, index) => {
    // console.log(`  ${index}: ${line.trim()}`);
  });

  // Look for the controller file in the stack trace
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // console.log(`🔍 Checking line ${i}: ${line.trim()}`);

    // Look for lines that contain controller files (not modelHelper.js)
    if (line.includes("controllers/") && !line.includes("modelHelper.js")) {
      // console.log(`🔍 Found controller line: ${line}`);

      // Try different regex patterns for file path extraction
      let filePath = null;

      // Pattern 1: (file:///path/to/file)
      let match = line.match(/\(file:\/\/\/(.+)\)/);
      if (match) {
        filePath = match[1];
      }

      // Pattern 2: (path/to/file)
      if (!filePath) {
        match = line.match(/\((.+)\)/);
        if (match) {
          filePath = match[1];
        }
      }

      // Pattern 3: at Function (path/to/file)
      if (!filePath) {
        match = line.match(/at\s+\w+\s+\((.+)\)/);
        if (match) {
          filePath = match[1];
        }
      }

      if (filePath) {
        const fileName = path.basename(filePath, ".js");
        console.log(
          `🔍 Auto-detected controller name: ${fileName} from ${filePath}`,
        );
        return fileName;
      }
    }
  }

  // Fallback: try to get from the immediate caller (line 2)
  if (lines.length > 2) {
    const callerLine = lines[2];
    console.log(`🔍 Trying fallback with line 2: ${callerLine.trim()}`);

    let filePath = null;
    let match = callerLine.match(/\((.+)\)/);
    if (match) {
      filePath = match[1];
    }

    if (filePath) {
      const fileName = path.basename(filePath, ".js");
      console.log(`🔍 Fallback controller name: ${fileName} from ${filePath}`);
      return fileName;
    }
  }

  console.log("⚠️ Could not detect controller name, using default: user");
  return "user"; // Default fallback
};

/**
 * Dynamically get model based on controller name
 * @param {string} controllerName - The name of the controller/model
 * @param {string} customPath - Optional custom path to models directory
 * @returns {Object} Mongoose model
 */
const getModelFromController = (controllerName, customPath = null) => {
  if (!controllerName) {
    throw new Error("Controller name is required");
  }

  // Determine models directory path
  const modelsPath = customPath || path.join(__dirname, "..", "models");

  // Dynamic require based on model name
  try {
    const Model = require(path.join(modelsPath, controllerName));
    return Model;
  } catch (error) {
    throw new Error(`Model '${controllerName}' not found in ${modelsPath}`);
  }
};

/**
 * Get base URL from request or environment variable
 * @param {Object} req - Express request object (optional)
 * @returns {string} Base URL
 */
const getBaseUrl = (req = null) => {
  // First, try to get from environment variable
  if (process.env.BASE_URL) {
    return process.env.BASE_URL;
  }

  // If request is provided, construct from request
  if (req) {
    const protocol = req.protocol || "http";
    const host =
      typeof req.get === "function" ?
        req.get("host") || ""
      : String(
          (req.headers && (req.headers.host || req.headers.Host)) || "",
        ).trim();
    const safeHost = host || "localhost:8000";
    return `${protocol}://${safeHost}`;
  }

  // Default fallback
  return "http://localhost:8000";
};

/**
 * Transform image URLs to full URLs
 * @param {Object} data - The data object to transform
 * @param {Object} Model - The Mongoose model
 * @param {Object} req - Express request object (optional)
 * @returns {Object} Data with transformed image URLs
 */
const transformImageUrls = (data, Model, req = null) => {
  if (!data || !Model) {
    return data;
  }

  const assetBaseUrl = getPublicAssetBaseUrl(req);
  const schema = Model.schema;
  const transformedData = { ...data };

  const toPublicImageUrl = (imgPath) => {
    if (typeof imgPath !== "string" || imgPath.trim() === "") {
      return imgPath;
    }
    if (imgPath.startsWith("http://") || imgPath.startsWith("https://")) {
      return normalizePublicUploadUrl(imgPath);
    }
    const normalizedPath = imgPath.startsWith("/") ? imgPath : `/${imgPath}`;
    return `${assetBaseUrl}${normalizedPath}`;
  };

  // Find all fields with field_type: "image"
  Object.keys(schema.paths).forEach((fieldName) => {
    const field = schema.paths[fieldName];
    const fieldConfig = schema.obj[fieldName];

    // Check if this is an image field
    if (fieldConfig && fieldConfig.field_type === "image") {
      const imageValue = transformedData[fieldName];

      if (imageValue) {
        // Handle array of images (e.g., multi_images)
        if (Array.isArray(imageValue)) {
          transformedData[fieldName] = imageValue.map((imgPath) =>
            toPublicImageUrl(imgPath),
          );
        }
        // Handle single image string
        else if (typeof imageValue === "string" && imageValue.trim() !== "") {
          transformedData[fieldName] = toPublicImageUrl(imageValue);
        }
      }
    }
  });

  return transformedData;
};

/**
 * Handle image upload for fields with field_type: "image"
 * Supports multiple files if the client sends multiple files under the same field name.
 * Products → uploads/products/<company_id>/<product_id>/
 * Other models → uploads/{modelName}/{recordId}/
 * @param {Object} req - Express request object
 * @param {string} fieldName - The field name
 * @param {string} modelName - The model name
 * @param {string} recordId - The record ID
 * @param {Object} [options]
 * @param {string|Object} [options.companyId] - Required for product uploads
 * @returns {Promise<string|string[]|null>} The uploaded image path(s) or null if no image
 */
const handleImageUpload = async (
  req,
  fieldName,
  modelName,
  recordId,
  options = {},
) => {
  try {
    // Check if there's a file in the request
    if (!req.files || !req.files[fieldName]) {
      return null;
    }

    const uploaded = req.files[fieldName];
    const filesArray = Array.isArray(uploaded) ? uploaded : [uploaded];

    // Validate file types
    const allowedTypes = [
      "image/jpeg",
      "image/jpg",
      "image/png",
      "image/gif",
      "image/webp",
      "image/avif",
    ];

    const {
      resolveUploadDirSegments,
      isProductUploadModel,
    } = require("./productImagePaths");

    const companyId =
      options.companyId ??
      req.user?.company_id ??
      req.body?.company_id ??
      null;

    if (isProductUploadModel(modelName) && !companyId) {
      throw new Error(
        "company_id is required to upload product images (uploads/products/<company_id>/<product_id>)",
      );
    }

    const dirSegments = resolveUploadDirSegments(
      modelName,
      recordId,
      companyId,
    );
    const uploadDir = path.join(__dirname, "..", ...dirSegments);
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }

    const moveOne = (file, index) =>
      new Promise((resolve, reject) => {
        if (!allowedTypes.includes(file.mimetype)) {
          return reject(
            new Error(
              `Invalid file type. Allowed types: ${allowedTypes.join(", ")}`,
            ),
          );
        }
        const timestamp = Date.now();
        const fileExtension = path.extname(file.name);
        const fileName = `${fieldName}_${timestamp}_${index}${fileExtension}`;
        const filePath = path.join(uploadDir, fileName);
        file.mv(filePath, (err) => {
          if (err) {
            console.error("Error moving file:", err);
            return reject(new Error("Failed to save image file"));
          }
          const relativePath = path
            .join(...dirSegments, fileName)
            .replace(/\\/g, "/");
          console.log(`✅ Image uploaded successfully: ${relativePath}`);
          resolve(relativePath);
        });
      });

    const paths = await Promise.all(
      filesArray.map((f, idx) => moveOne(f, idx)),
    );
    const uploadedPaths = Array.isArray(uploaded) ? paths : paths[0];

    // company.allow_upload_product_image_original === false → keep thumb size only
    if (isProductUploadModel(modelName)) {
      return enforceProductImageOriginalPolicy(uploadedPaths, {
        companyId,
        fieldName,
      });
    }

    return uploadedPaths;
  } catch (error) {
    console.error("❌ Image upload error:", error);
    throw error;
  }
};

/** Populated subdocs (e.g. `company_id` with `{ _id, company_name }`) must be reduced to an id for ObjectId paths. */
function coalesceObjectId(value) {
  if (value == null || value === "") {
    return value;
  }
  const mongoose = require("mongoose");
  if (value instanceof mongoose.Types.ObjectId) {
    return value;
  }
  if (typeof value === "object" && value._id != null) {
    return coalesceObjectId(value._id);
  }
  const str = String(value).trim();
  if (mongoose.Types.ObjectId.isValid(str) && str.length === 24) {
    return new mongoose.Types.ObjectId(str);
  }
  return value;
}

/**
 * Best-effort `logs` row when handleGenericCreate/Update returns `success: false`.
 * Lazy-requires logControllerError to avoid circular import at module load.
 */
async function maybeLogGenericCrudFailure(
  req,
  controllerName,
  operation,
  result,
  options = {},
) {
  if (!result || result.success !== false) return;
  if (options.skipFailureLog === true || req._skipGenericCrudFailureLog) return;

  const modelName =
    controllerName && String(controllerName).trim() !== "" ?
      String(controllerName).trim()
    : getControllerName();
  if (modelName === "logs") return;

  try {
    const { logGenericCrudFailure } = require("./logControllerError");
    const idParam = options.idParam || "id";
    await logGenericCrudFailure(req, modelName, operation, result, {
      recordId:
        operation === "update" ?
          (req.params?.[idParam] ?? req.params?.id)
        : undefined,
      fallbackUrl: req.originalUrl || req.path,
      fallbackCompanyId: req.user?.company_id,
      inTransaction: Boolean(options.session),
    });
  } catch (logErr) {
    console.error("[maybeLogGenericCrudFailure]", logErr.message, {
      model: modelName,
      operation,
    });
  }
}

/**
 * Generic create function that works for any model
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @param {string} controllerName - The name of the controller/model (optional, auto-detected if not provided)
 * @param {Object} options - Additional options (`skipFailureLog` suppresses automatic logs row)
 * @returns {Promise} Express response
 */
const handleGenericCreateCore = async (
  req,
  controllerName = null,
  options = {},
) => {
  // Auto-detect controller name if not provided or empty
  const modelName =
    controllerName && controllerName.trim() !== "" ?
      controllerName
    : getControllerName();

  const {
    excludeFields = [], // Fields to exclude from response
    customValidation = null, // Custom validation function
    beforeCreate = null, // (modelData, req) => void | false | { success: false, status?, error?, message?, details? }
    afterCreate = null, // Function to run after creating (third arg: mongoose ClientSession when passed in options)
    errorHandlers = {}, // Custom error handlers
    session = null, // Optional Mongo session (caller-owned); use with session.withTransaction
    quiet = false, // Skip verbose debug console.log (POS / bulk hot paths)
  } = options;

  const createLog = quiet ? () => {} : (...args) => console.log(...args);

  if (!req.body || Object.keys(req.body).length === 0) {
    return {
      success: false,
      status: 400,
      error: "Request body is empty",
      message: "Please send form data with required fields",
      contentType:
        typeof req.get === "function" ?
          req.get("Content-Type")
        : req.headers?.["content-type"] || req.headers?.["Content-Type"],
    };
  }

  try {
    const mongoose = require("mongoose");
    // Dynamically get the model
    const Model = getModelFromController(modelName);
    const modelSchema = Model.schema.obj;

    // Debug: Log the incoming request data
    createLog("🔍 handleGenericCreate - Raw req.body:", req.body);
    createLog(
      "🔍 handleGenericCreate - req.body keys:",
      Object.keys(req.body),
    );
    createLog(
      "🔍 handleGenericCreate - modelSchema keys:",
      Object.keys(modelSchema),
    );

    // Run custom validation if provided
    if (customValidation) {
      const validationResult = await customValidation(req.body, modelSchema);
      if (validationResult.error) {
        return {
          success: false,
          status: 400,
          ...validationResult,
        };
      }
    }

    // Prepare data for creation (only include fields that exist in schema)
    const modelData = {};

    // Process regular fields
    Object.keys(req.body).forEach((key) => {
      if (modelSchema[key]) {
        const fieldConfig = modelSchema[key];
        let value = req.body[key];

        // Handle ObjectID fields - convert empty strings to null
        if (fieldConfig.type && fieldConfig.type.name === "ObjectId") {
          if (value === "" || value === "null" || value === undefined) {
            modelData[key] = null;
          } else {
            modelData[key] = coalesceObjectId(value);
          }
        } else {
          // For non-ObjectID fields, trim as usual
          // Only trim if value exists and has a trim method (strings)
          if (value && typeof value === "string") {
            modelData[key] = value.trim();
          } else if (value !== undefined && value !== null) {
            // For non-string values (numbers, booleans, objects, arrays), keep as is
            modelData[key] = value;
          }
        }
      }
    });

    // Mongoose `timestamps` add createdAt/updatedAt to `schema.paths` but not `schema.obj`,
    // so they are skipped by the loop above. Accept them for backfills / historical rows.
    const applyOptionalTimestamp = (tsKey) => {
      if (!Model.schema.paths[tsKey]) return;
      const raw =
        req.body[tsKey] ??
        (tsKey === "createdAt" ? req.body.created_at : undefined) ??
        (tsKey === "updatedAt" ? req.body.updated_at : undefined);
      if (raw === undefined || raw === null || raw === "") return;
      if (typeof raw === "string") {
        const t = raw.trim();
        if (!t.length) return;
        const parsed = new Date(t);
        modelData[tsKey] = Number.isNaN(parsed.getTime()) ? t : parsed;
      } else if (raw instanceof Date) {
        modelData[tsKey] = raw;
      } else if (typeof raw === "number" && Number.isFinite(raw)) {
        modelData[tsKey] = new Date(raw);
      }
    };
    applyOptionalTimestamp("createdAt");
    applyOptionalTimestamp("updatedAt");
    if (
      modelData.createdAt != null &&
      modelData.updatedAt === undefined &&
      Model.schema.paths.updatedAt
    ) {
      modelData.updatedAt = modelData.createdAt;
    }

    createLog("🔧 About to start nested array processing...");

    // Process nested array fields (e.g., warehouse_inventory[warehouse_id], warehouse_inventory[quantity], warehouse_inventory[0][warehouse_id])
    createLog("🚀 Starting nested array processing...");
    createLog("🚀 req.body keys:", Object.keys(req.body));
    createLog(
      "🚀 modelData before nested processing:",
      JSON.stringify(modelData, null, 2),
    );

    Object.keys(req.body).forEach((key) => {
      createLog(`🔍 Checking key: ${key}`);

      // Handle both indexed and non-indexed arrays
      // Pattern 2: field[index][subfield] (e.g., warehouse_inventory[0][warehouse_id]) - Check this FIRST
      // Pattern 1: field[subfield] (e.g., warehouse_inventory[warehouse_id])
      let arrayMatch = key.match(/^(.+)\[(\d+)\]\[(\w+)\]$/);
      let arrayFieldName, arrayItemField, index;

      if (arrayMatch) {
        // Pattern 2: field[index][subfield]
        arrayFieldName = arrayMatch[1];
        index = parseInt(arrayMatch[2]);
        arrayItemField = arrayMatch[3];
        createLog(
          `🔍 Pattern 2 match: ${key} -> ${arrayFieldName}[${index}].${arrayItemField}`,
        );
      } else {
        // Pattern 1: field[subfield]
        arrayMatch = key.match(/^(.+)\[(\w+)\]$/);
        if (arrayMatch) {
          arrayFieldName = arrayMatch[1];
          arrayItemField = arrayMatch[2];
          index = 0; // Default to index 0
          createLog(
            `🔍 Pattern 1 match: ${key} -> ${arrayFieldName}[${index}].${arrayItemField}`,
          );
        }
      }

      if (arrayMatch) {
        // Check if this is a valid array field in the schema
        createLog(
          `🔍 Checking schema for ${arrayFieldName}:`,
          modelSchema[arrayFieldName],
        );
        createLog(`🔍 Is array:`, Array.isArray(modelSchema[arrayFieldName]));
        createLog(
          `🔍 Is type array:`,
          Array.isArray(modelSchema[arrayFieldName]?.type),
        );

        if (
          modelSchema[arrayFieldName] &&
          Array.isArray(modelSchema[arrayFieldName].type)
        ) {
          createLog(`🔍 Processing array field: ${arrayFieldName}`);
          if (!modelData[arrayFieldName]) {
            modelData[arrayFieldName] = [];
          }

          const value = req.body[key];

          // Ensure we have an object at this index
          if (!modelData[arrayFieldName][index]) {
            modelData[arrayFieldName][index] = {};
          }

          // Set the field value
          modelData[arrayFieldName][index][arrayItemField] = value;
          createLog(
            `🏭 Processed nested array field: ${key} -> ${arrayFieldName}[${index}].${arrayItemField} = ${value}`,
          );
        } else {
          createLog(
            `🔍 Schema field not found or not array: ${arrayFieldName}`,
          );
        }
      } else {
        createLog(`🔍 No array match for key: ${key}`);
      }
    });

    // Process map fields (e.g., permissions[integration][view])
    Object.keys(req.body).forEach((key) => {
      const mapMatch = key.match(/^(.+)\[([^\]]+)\]\[([^\]]+)\]$/);
      if (!mapMatch) {
        return;
      }

      const mapFieldName = mapMatch[1];
      const mapKey = mapMatch[2];
      const mapSubField = mapMatch[3];

      const schemaPath = Model.schema.paths[mapFieldName];
      const isMapField =
        schemaPath &&
        typeof schemaPath.instance === "string" &&
        schemaPath.instance.toLowerCase().startsWith("map");

      if (!isMapField) {
        createLog(
          `🔍 ${mapFieldName} is not a Map field, skipping map processing`,
        );
        return;
      }

      if (!modelData[mapFieldName]) {
        modelData[mapFieldName] = {};
      }

      if (!modelData[mapFieldName][mapKey]) {
        modelData[mapFieldName][mapKey] = {};
      }

      const rawValue = req.body[key];
      let value = rawValue;

      if (typeof rawValue === "string") {
        const lower = rawValue.toLowerCase();
        if (lower === "true") {
          value = true;
        } else if (lower === "false") {
          value = false;
        }
      }

      modelData[mapFieldName][mapKey][mapSubField] = value;
      createLog(
        `🗺️ Processed map field: ${mapFieldName}[${mapKey}].${mapSubField} =`,
        value,
      );
    });

    // Handle multiselect fields (ObjectId[] and String[]).
    // These fields come as indexed format or already parsed into arrays/objects.
    Object.keys(modelSchema).forEach((fieldName) => {
      const fieldConfig = modelSchema[fieldName];

      // Check if this is an array of ObjectIds using Model schema paths
      const schemaPath = Model.schema.paths[fieldName];
      const isObjectIdArray =
        schemaPath &&
        schemaPath.instance === "Array" &&
        schemaPath.caster &&
        schemaPath.caster.instance === "ObjectID";
      const isStringArray =
        schemaPath &&
        schemaPath.instance === "Array" &&
        schemaPath.caster &&
        schemaPath.caster.instance === "String";

      // Also check field_type for multiselect
      const isMultiselect = fieldConfig.field_type === "multiselect";

      if (isObjectIdArray || isStringArray || isMultiselect) {
        createLog(`🔍 Processing multiselect array field: ${fieldName}`);

        // FIRST: Check if field already exists in req.body (parsed from indexed format)
        if (
          req.body[fieldName] &&
          (Array.isArray(req.body[fieldName]) ||
            typeof req.body[fieldName] === "object")
        ) {
          createLog(
            `🔍 Found ${fieldName} directly in req.body:`,
            req.body[fieldName],
          );
          let values = req.body[fieldName];

          // Extract values from objects if array contains objects
          const extractedValues = [];
          if (Array.isArray(values)) {
            values.forEach((val, idx) => {
              if (
                val &&
                typeof val === "object" &&
                !Array.isArray(val) &&
                !(val instanceof mongoose.Types.ObjectId)
              ) {
                // Extract value from object like { '0': 'id' }
                const objValue = Object.values(val)[0];
                if (objValue) {
                  extractedValues.push(objValue);
                  createLog(
                    `✅ Extracted from object at index ${idx}:`,
                    objValue,
                  );
                }
              } else {
                extractedValues.push(val);
              }
            });
          } else if (typeof values === "object" && values !== null) {
            // Handle object with numeric keys like { '0': 'id', '1': 'id2' }
            const sortedKeys = Object.keys(values).sort(
              (a, b) => parseInt(a) - parseInt(b),
            );
            sortedKeys.forEach((key) => {
              extractedValues.push(values[key]);
            });
          }

          values =
            extractedValues.length > 0 ? extractedValues
            : Array.isArray(values) ? values
            : [values];

          // Convert to the expected array element type.
          const processedValues = [];
          values.forEach((val, idx) => {
            if (!val || val === "" || val === null || val === undefined) return;

            if (isStringArray || (isMultiselect && !isObjectIdArray)) {
              if (typeof val === "string") {
                const trimmedVal = val.trim();
                if (trimmedVal.length > 0) {
                  processedValues.push(trimmedVal);
                }
              } else {
                processedValues.push(String(val));
              }
            } else if (val instanceof mongoose.Types.ObjectId) {
              processedValues.push(val);
            } else if (typeof val === "string") {
              const trimmedVal = val.trim();
              // Handle stringified JSON arrays
              if (
                (trimmedVal.startsWith("[") || trimmedVal.startsWith("{")) &&
                trimmedVal.length > 1
              ) {
                try {
                  let jsonString = trimmedVal.replace(/'/g, '"');
                  const parsed = JSON.parse(jsonString);
                  if (Array.isArray(parsed)) {
                    parsed.forEach((item) => {
                      if (typeof item === "object" && item !== null) {
                        const objVal = Object.values(item)[0];
                        if (objVal && mongoose.Types.ObjectId.isValid(objVal)) {
                          processedValues.push(
                            new mongoose.Types.ObjectId(objVal),
                          );
                        }
                      } else if (mongoose.Types.ObjectId.isValid(item)) {
                        processedValues.push(new mongoose.Types.ObjectId(item));
                      }
                    });
                    return;
                  }
                } catch (e) {
                  // Not valid JSON, continue
                }
              }

              if (mongoose.Types.ObjectId.isValid(trimmedVal)) {
                processedValues.push(new mongoose.Types.ObjectId(trimmedVal));
              }
            }
          });

          modelData[fieldName] = processedValues;
          createLog(
            `✅ Processed multiselect field ${fieldName}:`,
            modelData[fieldName],
          );
          delete req.body[fieldName]; // Remove to prevent re-processing
          return;
        }

        // SECOND: Check for indexed format (category_id[0], category_id[1], etc.)
        const indexedPattern = new RegExp(`^${fieldName}\\[\\d+\\]$`);
        const indexedValues = [];
        Object.keys(req.body).forEach((key) => {
          if (indexedPattern.test(key)) {
            const index = parseInt(key.match(/\[(\d+)\]/)[1]);
            let value = req.body[key];

            // Handle stringified values
            if (typeof value === "string") {
              value = value.trim();
              if (
                (value.startsWith("[") || value.startsWith("{")) &&
                value.length > 1
              ) {
                try {
                  let jsonString = value.replace(/'/g, '"');
                  const parsed = JSON.parse(jsonString);
                  if (Array.isArray(parsed)) {
                    parsed.forEach((item, i) => {
                      if (typeof item === "object" && item !== null) {
                        const objValue = Object.values(item)[0];
                        if (objValue) {
                          indexedValues[index + i] = objValue;
                        }
                      } else {
                        indexedValues[index + i] = item;
                      }
                    });
                    return;
                  }
                } catch (e) {
                  // Not valid JSON
                }
              }
            }

            indexedValues[index] = value;
          }
        });

        if (indexedValues.length > 0) {
          const processedValues = [];
          indexedValues
            .filter((v) => v !== undefined && v !== null)
            .forEach((val) => {
              if (isStringArray || (isMultiselect && !isObjectIdArray)) {
                if (typeof val === "string") {
                  const trimmedVal = val.trim();
                  if (trimmedVal.length > 0) {
                    processedValues.push(trimmedVal);
                  }
                } else {
                  processedValues.push(String(val));
                }
              } else if (val instanceof mongoose.Types.ObjectId) {
                processedValues.push(val);
              } else if (
                typeof val === "string" &&
                mongoose.Types.ObjectId.isValid(val.trim())
              ) {
                processedValues.push(new mongoose.Types.ObjectId(val.trim()));
              }
            });
          modelData[fieldName] = processedValues;
          createLog(
            `✅ Processed indexed multiselect field ${fieldName}:`,
            modelData[fieldName],
          );

          // Remove indexed fields from req.body
          Object.keys(req.body).forEach((key) => {
            if (indexedPattern.test(key)) {
              delete req.body[key];
            }
          });
        }
      }
    });

    // Debug: Log the final processed data
    createLog(
      "🔍 handleGenericCreate - Final modelData:",
      JSON.stringify(modelData, null, 2),
    );
    createLog(
      "🔍 handleGenericCreate - modelData keys:",
      Object.keys(modelData),
    );

    // Automatically set created_by if field exists and user is authenticated
    if (req.user && req.user._id && modelSchema.created_by) {
      modelData.created_by = req.user._id;
    }

    // Same pattern as blog/transaction: `user_id` when schema expects poster
    if (req.user && req.user._id && modelSchema.user_id && !modelData.user_id) {
      modelData.user_id = req.user._id;
    }

    // Automatically set company_id if field exists and user has company_id
    createLog(`🔍 Checking company_id assignment:`, {
      hasUser: !!req.user,
      hasCompanyId: !!(req.user && req.user.company_id),
      hasSchemaField: !!modelSchema.company_id,
      userCompanyId: req.user?.company_id,
      modelName: controllerName,
    });

    if (req.user && req.user.company_id && modelSchema.company_id) {
      modelData.company_id = coalesceObjectId(req.user.company_id);
      // createLog(`✅ Automatically set company_id to:`, modelData.company_id);
    }

    // Automatically generate EAN13 barcode if barcode field is empty and exists in schema
    if (
      modelSchema.barcode &&
      (!modelData.barcode || modelData.barcode.trim() === "")
    ) {
      const { generateProductBarcode } = require("./barcodeGenerator");
      modelData.barcode = generateProductBarcode();
      // createLog("🏷️ Generated new EAN13 barcode for API:", modelData.barcode);
    }

    // createLog(`📝 Preparing data for ${modelName} creation:`, {
    //   receivedFields: Object.keys(req.body),
    //   schemaFields: Object.keys(modelSchema),
    //   modelDataFields: Object.keys(modelData),
    // });

    // Add default values for fields with defaults (only when absent from modelData).
    // Do not use `!modelData[field]` — `false`, `0`, and `""` are valid explicit values.
    Object.keys(modelSchema).forEach((field) => {
      const fieldConfig = modelSchema[field];
      if (fieldConfig.default !== undefined && modelData[field] === undefined) {
        const def = fieldConfig.default;
        modelData[field] =
          typeof def === "function" ? def.call(modelData) : def;
      }
    });

    // Handle image uploads for fields with field_type: "image"
    const imageFields = Object.keys(modelSchema).filter((field) => {
      const fieldConfig = modelSchema[field];
      return fieldConfig.field_type === "image";
    });

    // Run beforeCreate hook if provided (may abort: return `false` or `{ success: false, ... }`)
    if (beforeCreate) {
      const beforeResult = await beforeCreate(modelData, req);
      if (beforeResult === false) {
        return {
          success: false,
          status: 400,
          error: "Creation aborted",
          message: "beforeCreate returned false",
        };
      }
      if (
        beforeResult &&
        typeof beforeResult === "object" &&
        beforeResult.success === false
      ) {
        return {
          success: false,
          status: beforeResult.status || 400,
          error: beforeResult.error || "Creation aborted",
          message: beforeResult.message,
          details: beforeResult.details,
          code: beforeResult.code,
        };
      }
    }

    const requiredFields = Object.keys(modelSchema).filter((field) => {
      const fieldConfig = modelSchema[field];
      return fieldConfig.required === true && !fieldConfig.default;
    });
    const missingFields = requiredFields.filter((field) => {
      const value = modelData[field];
      if (value === undefined || value === null) {
        return true;
      }
      if (typeof value === "string") {
        return value.trim().length === 0;
      }
      if (value instanceof mongoose.Types.ObjectId) {
        return false;
      }
      if (value instanceof Date) {
        return false;
      }
      if (Buffer.isBuffer(value)) {
        return value.length === 0;
      }
      // `0` is valid for numeric required fields (e.g. transaction amount); `!0` is wrongly "missing"
      if (typeof value === "number") {
        return Number.isNaN(value);
      }
      return !value;
    });
    if (missingFields.length > 0) {
      return buildMissingFieldsPayload(
        missingFields,
        requiredFields,
        Object.keys(modelData),
      );
    }

    createLog(`✅ Creating ${modelName} with data:`, {
      ...modelData,
      password: modelData.password ? "[HIDDEN]" : undefined,
    });

    const result =
      session ?
        (await Model.create([modelData], { session }))[0]
      : await Model.create(modelData);

    // Now handle image uploads with the record ID
    for (const imageField of imageFields) {
      try {
        const uploaded = await handleImageUpload(
          req,
          imageField,
          modelName,
          result._id.toString(),
          {
            companyId:
              result.company_id || req.user?.company_id || req.body?.company_id,
          },
        );
        if (uploaded) {
          // If schema expects array (type: [String]) store as array; else store single string
          const expectsArray =
            Array.isArray(Model.schema.obj[imageField]?.type) ||
            Model.schema.paths[imageField]?.instance === "Array";
          result[imageField] =
            expectsArray ?
              Array.isArray(uploaded) ?
                uploaded
              : [uploaded]
            : Array.isArray(uploaded) ? uploaded[0]
            : uploaded;
          await result.save(session ? { session } : {});
        }
      } catch (error) {
        console.error(
          `❌ Error uploading image for field ${imageField}:`,
          error,
        );
        // Continue with other fields even if one image upload fails
      }
    }

    // Run afterCreate hook if provided
    if (afterCreate) {
      await afterCreate(result, req, session);
    }

    // Prepare response data (exclude specified fields and transform image URLs)
    const responseData = { ...result.toObject({ flattenMaps: true }) };
    excludeFields.forEach((field) => {
      delete responseData[field];
    });

    // Transform image URLs to full URLs
    const transformedData = transformImageUrls(responseData, Model, req);
    stripPasswordFieldsDeep(transformedData);

    return {
      success: true,
      status: 201,
      data: transformedData,
    };
  } catch (error) {
    console.error("❌ Creation error:", error);

    // Handle custom error handlers first
    if (errorHandlers[error.code]) {
      return errorHandlers[error.code](error);
    }

    // Handle specific error types
    switch (error.name) {
      case "ValidationError":
        return buildValidationFailurePayload(error);

      case "CastError":
        return {
          success: false,
          status: 400,
          error: "Invalid data type",
          details: `${error.path} should be ${error.kind}`,
          message: `${error.path} should be ${error.kind}`,
          type: "cast",
        };

      case "MongoError":
      case "MongoServerError":
        // Handle MongoDB specific errors
        switch (error.code) {
          case 11000:
            const duplicateField = Object.keys(error.keyPattern)[0];
            return {
              success: false,
              status: 409,
              error: "Duplicate entry",
              details: `${duplicateField} already exists`,
              message: `${duplicateField} already exists`,
              type: "duplicate",
            };
          case 121:
            return {
              success: false,
              status: 400,
              error: "Document validation failed",
              details: error.errmsg,
              type: "document_validation",
            };
          default:
            return {
              success: false,
              status: 500,
              error: "Database error",
              details: error.message,
              type: "database",
            };
        }

      case "TypeError":
        return {
          success: false,
          status: 400,
          error: "Type error",
          details: error.message,
          type: "type",
        };

      case "ReferenceError":
        return {
          success: false,
          status: 500,
          error: "Reference error",
          details: error.message,
          type: "reference",
        };

      case "SyntaxError":
        return {
          success: false,
          status: 400,
          error: "Syntax error",
          details: error.message,
          type: "syntax",
        };

      case "RangeError":
        return {
          success: false,
          status: 400,
          error: "Range error",
          details: error.message,
          type: "range",
        };

      case "URIError":
        return {
          success: false,
          status: 400,
          error: "URI error",
          details: error.message,
          type: "uri",
        };

      case "EvalError":
        return {
          success: false,
          status: 500,
          error: "Evaluation error",
          details: error.message,
          type: "eval",
        };

      default:
        // Handle unknown errors
        {
          const httpHandled = responseFromExplicitHttpError(error);
          if (httpHandled) return httpHandled;
        }
        if (error.code) {
          // Handle HTTP status codes
          const statusCode =
            error.code >= 400 && error.code < 600 ? error.code : 500;
          return {
            success: false,
            status: statusCode,
            error: error.message || "Unknown error",
            details: error.stack,
            type: "unknown",
            code: error.code,
          };
        }

        // Handle network/connection errors
        if (error.message && error.message.includes("ECONNREFUSED")) {
          return {
            success: false,
            status: 503,
            error: "Database connection failed",
            details: "Unable to connect to database",
            type: "connection",
          };
        }

        if (error.message && error.message.includes("timeout")) {
          return {
            success: false,
            status: 408,
            error: "Request timeout",
            details: "Operation timed out",
            type: "timeout",
          };
        }

        // Handle memory errors
        if (error.message && error.message.includes("ENOMEM")) {
          return {
            success: false,
            status: 507,
            error: "Insufficient storage",
            details: "Server is out of memory",
            type: "memory",
          };
        }

        // Handle file system errors
        if (error.code && error.code.startsWith("ENOENT")) {
          return {
            success: false,
            status: 500,
            error: "File not found",
            details: "Required file or directory not found",
            type: "file_system",
          };
        }

        // Generic error handler — always expose the real message; append stack in development
        {
          const msg =
            (
              error &&
              typeof error.message === "string" &&
              error.message.trim().length > 0
            ) ?
              error.message.trim()
            : String(error);
          return {
            success: false,
            status: 500,
            error: msg,
            details:
              process.env.NODE_ENV === "development" && error.stack ?
                `${msg}\n${error.stack}`
              : msg,
            type: "internal",
            timestamp: new Date().toISOString(),
          };
        }
    }
  }
};

/**
 * Generic update function that works with any model
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @param {string} controllerName - The name of the controller/model (required)
 * @param {Object} options - Additional options
 * @returns {Promise} Express response
 */
const handleGenericUpdateCore = async (req, controllerName, options = {}) => {
  // Auto-detect controller name if not provided or empty
  const modelName =
    controllerName && controllerName.trim() !== "" ?
      controllerName
    : getControllerName();

  if (!modelName) {
    return {
      success: false,
      status: 500,
      error: "Controller name is required",
      details: "Please provide the controller name as the third parameter",
      type: "configuration",
    };
  }

  const {
    idParam = "id", // URL parameter name for ID (default: 'id')
    excludeFields = [], // Fields to exclude from response
    customValidation = null, // Custom validation function
    beforeUpdate = null, // Function to run before updating
    afterUpdate = null, // Function to run after updating (fourth arg: ClientSession when in options)
    errorHandlers = {}, // Custom error handlers
    allowedFields = [], // Fields that can be updated (empty = all fields)
    filter = {}, // Additional filters (e.g., { company_id: req.user.company_id })
    session = null, // Optional Mongo session (caller-owned)
  } = options;

  // Get ID from URL parameters
  const recordId = req.params[idParam];
  if (!recordId) {
    return {
      success: false,
      status: 400,
      error: "Record ID is required",
      details: `Please provide ${idParam} in the URL parameters`,
      type: "missing_id",
    };
  }

  if (!req.body || Object.keys(req.body).length === 0) {
    return {
      success: false,
      status: 400,
      error: "Request body is empty",
      message: "Please send form data with fields to update",
      contentType:
        typeof req.get === "function" ?
          req.get("Content-Type")
        : req.headers?.["content-type"] || req.headers?.["Content-Type"],
    };
  }

  try {
    // Dynamically get the model
    const Model = getModelFromController(modelName);
    const modelSchema = Model.schema.obj;

    // Find the existing record
    let existingQ = Model.findOne({ _id: recordId, ...filter });
    if (session) existingQ = existingQ.session(session);
    const existingRecord = await existingQ;
    if (!existingRecord) {
      let details = `${modelName} with ID ${recordId} not found`;
      let context = undefined;
      const tenantCompanyId = coalesceObjectId(filter.company_id);
      if (tenantCompanyId) {
        let existsQ = Model.findById(recordId).select(
          "_id company_id deletedAt",
        );
        if (session) existsQ = existsQ.session(session);
        const existsAnyTenant = await existsQ.lean();
        if (existsAnyTenant) {
          const recordCompanyId = coalesceObjectId(existsAnyTenant.company_id);
          details = `${modelName} with ID ${recordId} not found for your company (authenticated company_id does not match this record)`;
          context = {
            authenticated_company_id: String(tenantCompanyId),
            record_company_id:
              recordCompanyId != null ? String(recordCompanyId) : null,
          };
        }
      }
      return {
        success: false,
        status: 404,
        error: "Record not found",
        details,
        type: "not_found",
        ...(context ? { context } : {}),
      };
    }

    // Prepare update data (only include fields that exist in schema)
    const updateData = {};

    // If allowedFields is specified, only allow those fields
    if (allowedFields.length > 0) {
      Object.keys(req.body).forEach((key) => {
        if (
          (modelSchema[key] || Model.schema.paths[key]) &&
          allowedFields.includes(key)
        ) {
          const fieldConfig = modelSchema[key] || { type: String };
          let value = req.body[key];

          // Handle ObjectID fields - convert empty strings to null
          if (fieldConfig.type && fieldConfig.type.name === "ObjectId") {
            if (value === "" || value === "null" || value === undefined) {
              updateData[key] = null;
            } else {
              updateData[key] = coalesceObjectId(value);
            }
          } else {
            // Handle multiselect fields - ensure they are arrays
            if (fieldConfig.field_type === "multiselect") {
              if (Array.isArray(value)) {
                updateData[key] = value;
              } else if (value !== undefined && value !== null) {
                // Convert single value to array
                updateData[key] = [value];
              }
            } else {
              // For non-ObjectID fields, trim as usual
              // Only trim if value exists and has a trim method (strings)
              if (typeof value === "string") {
                updateData[key] = value.trim();
              } else if (value !== undefined && value !== null) {
                // For non-string values (numbers, booleans, objects, arrays), keep as is
                updateData[key] = value;
              }
            }
          }
        }
      });
    } else {
      // If no allowedFields specified, allow all fields except password for security
      Object.keys(req.body).forEach((key) => {
        if ((modelSchema[key] || Model.schema.paths[key]) && key !== "password") {
          const fieldConfig = modelSchema[key] || { type: String };
          let value = req.body[key];

          // Handle ObjectID fields - convert empty strings to null
          if (fieldConfig.type && fieldConfig.type.name === "ObjectId") {
            if (value === "" || value === "null" || value === undefined) {
              updateData[key] = null;
            } else {
              updateData[key] = coalesceObjectId(value);
            }
          } else {
            // Handle multiselect fields - ensure they are arrays
            if (fieldConfig.field_type === "multiselect") {
              if (Array.isArray(value)) {
                updateData[key] = value;
              } else if (value !== undefined && value !== null) {
                // Convert single value to array
                updateData[key] = [value];
              }
            } else {
              // For non-ObjectID fields, trim as usual
              // Keep empty strings so address fields can be cleared.
              if (typeof value === "string") {
                updateData[key] = value.trim();
              } else if (value !== undefined && value !== null) {
                // For non-string values (numbers, booleans, objects, arrays), keep as is
                updateData[key] = value;
              }
            }
          }
        }
      });
    }

    // Mongoose `timestamps` add createdAt/updatedAt to `schema.paths` but not `schema.obj`,
    // so they are skipped by the loop above. Accept them for backfills / historical rows
    // (same behavior as handleGenericCreate).
    const applyOptionalTimestamp = (tsKey) => {
      if (!Model.schema.paths[tsKey]) return;
      const raw =
        req.body[tsKey] ??
        (tsKey === "createdAt" ? req.body.created_at : undefined) ??
        (tsKey === "updatedAt" ? req.body.updated_at : undefined);
      if (raw === undefined || raw === null || raw === "") return;
      if (typeof raw === "string") {
        const t = raw.trim();
        if (!t.length) return;
        const parsed = new Date(t);
        updateData[tsKey] = Number.isNaN(parsed.getTime()) ? t : parsed;
      } else if (raw instanceof Date) {
        updateData[tsKey] = raw;
      } else if (typeof raw === "number" && Number.isFinite(raw)) {
        updateData[tsKey] = new Date(raw);
      }
    };
    applyOptionalTimestamp("createdAt");
    applyOptionalTimestamp("updatedAt");

    // Multipart/form-data always sends strings — coerce Boolean schema fields.
    Object.keys(updateData).forEach((key) => {
      const fieldConfig = modelSchema[key];
      if (!fieldConfig || fieldConfig.type !== Boolean) return;
      const value = updateData[key];
      if (value === true || value === "true" || value === "1" || value === 1) {
        updateData[key] = true;
      } else if (
        value === false ||
        value === "false" ||
        value === "0" ||
        value === 0 ||
        value === ""
      ) {
        updateData[key] = false;
      } else {
        updateData[key] = Boolean(value);
      }
    });

    // Process map fields (e.g., permissions[integration][view]) — same as handleGenericCreate
    Object.keys(req.body).forEach((key) => {
      const mapMatch = key.match(/^(.+)\[([^\]]+)\]\[([^\]]+)\]$/);
      if (!mapMatch) {
        return;
      }

      const mapFieldName = mapMatch[1];
      const mapKey = mapMatch[2];
      const mapSubField = mapMatch[3];

      const schemaPath = Model.schema.paths[mapFieldName];
      const isMapField =
        schemaPath &&
        typeof schemaPath.instance === "string" &&
        schemaPath.instance.toLowerCase().startsWith("map");

      if (!isMapField) {
        return;
      }

      if (!updateData[mapFieldName]) {
        updateData[mapFieldName] = {};
      }

      if (!updateData[mapFieldName][mapKey]) {
        updateData[mapFieldName][mapKey] = {};
      }

      const rawValue = req.body[key];
      let value = rawValue;

      if (typeof rawValue === "string") {
        const lower = rawValue.toLowerCase();
        if (lower === "true") {
          value = true;
        } else if (lower === "false") {
          value = false;
        }
      }

      updateData[mapFieldName][mapKey][mapSubField] = value;
    });

    // Handle multiselect fields (fields with field_type: "multiselect" that come as fieldName[] from forms)
    Object.keys(modelSchema).forEach((fieldName) => {
      const fieldConfig = modelSchema[fieldName];
      // Check if field has field_type: "multiselect" and if request has fieldName[] format
      if (
        fieldConfig &&
        fieldConfig.field_type === "multiselect" &&
        req.body[`${fieldName}[]`] !== undefined
      ) {
        // console.log(`🔍 Processing multiselect field (UPDATE): ${fieldName}[]`);
        // console.log(`🔍 Raw form data:`, req.body[`${fieldName}[]`]);

        // Convert array field to proper format
        const multiselectValue = req.body[`${fieldName}[]`];
        updateData[fieldName] =
          Array.isArray(multiselectValue) ? multiselectValue : (
            [multiselectValue]
          );

        // console.log(`🔍 Processed data:`, updateData[fieldName]);

        // Remove the original array field key if it exists in updateData
        delete updateData[`${fieldName}[]`];
      }
    });

    // Handle multiselect fields (ObjectId[] and String[]) — e.g. role[0], category_id[0].
    // These fields come as indexed format or already parsed into arrays/objects.
    const mongoose = require("mongoose");
    Object.keys(modelSchema).forEach((fieldName) => {
      const fieldConfig = modelSchema[fieldName];

      // Check if this is an array of ObjectIds using Model schema paths
      const schemaPath = Model.schema.paths[fieldName];
      const isObjectIdArray =
        schemaPath &&
        schemaPath.instance === "Array" &&
        schemaPath.caster &&
        schemaPath.caster.instance === "ObjectID";
      const isStringArray =
        schemaPath &&
        schemaPath.instance === "Array" &&
        schemaPath.caster &&
        schemaPath.caster.instance === "String";

      // Also check field_type for multiselect
      const isMultiselect =
        fieldConfig && fieldConfig.field_type === "multiselect";

      if (isObjectIdArray || isStringArray || isMultiselect) {
        console.log(
          `🔍 Processing multiselect array field (UPDATE): ${fieldName}`,
        );

        // FIRST: Check if field already exists in req.body (parsed from indexed format)
        if (
          req.body[fieldName] &&
          (Array.isArray(req.body[fieldName]) ||
            typeof req.body[fieldName] === "object")
        ) {
          // console.log(
          //   `🔍 Found ${fieldName} directly in req.body:`,
          //   req.body[fieldName],
          // );
          let values = req.body[fieldName];

          // Extract values from objects if array contains objects
          const extractedValues = [];
          if (Array.isArray(values)) {
            values.forEach((val, idx) => {
              if (
                val &&
                typeof val === "object" &&
                !Array.isArray(val) &&
                !(val instanceof mongoose.Types.ObjectId)
              ) {
                // Extract value from object like { '0': 'id' }
                const objValue = Object.values(val)[0];
                if (objValue) {
                  extractedValues.push(objValue);
                  // console.log(
                  //   `✅ Extracted from object at index ${idx}:`,
                  //   objValue,
                  // );
                }
              } else {
                extractedValues.push(val);
              }
            });
          } else if (typeof values === "object" && values !== null) {
            // Handle object with numeric keys like { '0': 'id', '1': 'id2' }
            const sortedKeys = Object.keys(values).sort(
              (a, b) => parseInt(a) - parseInt(b),
            );
            sortedKeys.forEach((key) => {
              extractedValues.push(values[key]);
            });
          }

          values =
            extractedValues.length > 0 ? extractedValues
            : Array.isArray(values) ? values
            : [values];

          // Convert to the expected array element type.
          const processedValues = [];
          values.forEach((val, idx) => {
            if (!val || val === "" || val === null || val === undefined) return;

            if (isStringArray || (isMultiselect && !isObjectIdArray)) {
              if (typeof val === "string") {
                const trimmedVal = val.trim();
                if (trimmedVal.length > 0) {
                  processedValues.push(trimmedVal);
                }
              } else {
                processedValues.push(String(val));
              }
            } else if (val instanceof mongoose.Types.ObjectId) {
              processedValues.push(val);
            } else if (typeof val === "string") {
              const trimmedVal = val.trim();
              // Handle stringified JSON arrays
              if (
                (trimmedVal.startsWith("[") || trimmedVal.startsWith("{")) &&
                trimmedVal.length > 1
              ) {
                try {
                  let jsonString = trimmedVal.replace(/'/g, '"');
                  const parsed = JSON.parse(jsonString);
                  if (Array.isArray(parsed)) {
                    parsed.forEach((item) => {
                      if (typeof item === "object" && item !== null) {
                        const objVal = Object.values(item)[0];
                        if (objVal && mongoose.Types.ObjectId.isValid(objVal)) {
                          processedValues.push(
                            new mongoose.Types.ObjectId(objVal),
                          );
                        }
                      } else if (mongoose.Types.ObjectId.isValid(item)) {
                        processedValues.push(new mongoose.Types.ObjectId(item));
                      }
                    });
                    return;
                  }
                } catch (e) {
                  // Not valid JSON, continue
                }
              }

              if (mongoose.Types.ObjectId.isValid(trimmedVal)) {
                processedValues.push(new mongoose.Types.ObjectId(trimmedVal));
              }
            }
          });

          updateData[fieldName] = processedValues;
          // console.log(
          //   `✅ Processed multiselect field ${fieldName} (UPDATE):`,
          //   updateData[fieldName],
          // );
          delete req.body[fieldName]; // Remove to prevent re-processing
          return;
        }

        // SECOND: Check for indexed format (category_id[0], category_id[1], etc.)
        const indexedPattern = new RegExp(`^${fieldName}\\[\\d+\\]$`);
        const indexedValues = [];
        Object.keys(req.body).forEach((key) => {
          if (indexedPattern.test(key)) {
            const index = parseInt(key.match(/\[(\d+)\]/)[1]);
            let value = req.body[key];

            // Handle stringified values
            if (typeof value === "string") {
              value = value.trim();
              if (
                (value.startsWith("[") || value.startsWith("{")) &&
                value.length > 1
              ) {
                try {
                  let jsonString = value.replace(/'/g, '"');
                  const parsed = JSON.parse(jsonString);
                  if (Array.isArray(parsed)) {
                    parsed.forEach((item, i) => {
                      if (typeof item === "object" && item !== null) {
                        const objValue = Object.values(item)[0];
                        if (objValue) {
                          indexedValues[index + i] = objValue;
                        }
                      } else {
                        indexedValues[index + i] = item;
                      }
                    });
                    return;
                  }
                } catch (e) {
                  // Not valid JSON
                }
              }
            }

            indexedValues[index] = value;
          }
        });

        if (indexedValues.length > 0) {
          const processedValues = [];
          indexedValues
            .filter((v) => v !== undefined && v !== null)
            .forEach((val) => {
              if (isStringArray || (isMultiselect && !isObjectIdArray)) {
                if (typeof val === "string") {
                  const trimmedVal = val.trim();
                  if (trimmedVal.length > 0) {
                    processedValues.push(trimmedVal);
                  }
                } else {
                  processedValues.push(String(val));
                }
              } else if (val instanceof mongoose.Types.ObjectId) {
                processedValues.push(val);
              } else if (
                typeof val === "string" &&
                mongoose.Types.ObjectId.isValid(val.trim())
              ) {
                processedValues.push(new mongoose.Types.ObjectId(val.trim()));
              }
            });
          updateData[fieldName] = processedValues;
          // console.log(
          //   `✅ Processed indexed multiselect field ${fieldName} (UPDATE):`,
          //   updateData[fieldName],
          // );

          // Remove indexed fields from req.body
          Object.keys(req.body).forEach((key) => {
            if (indexedPattern.test(key)) {
              delete req.body[key];
            }
          });
        }
      }
    });

    // Process nested array fields for updates
    // Handle both indexed format (attribute_values[0][name]) and non-indexed format (attribute_values[name])
    Object.keys(req.body).forEach((key) => {
      // Skip multiselect fields that are already handled (format: fieldName[])
      if (
        key.endsWith("[]") &&
        modelSchema[key.slice(0, -2)] &&
        modelSchema[key.slice(0, -2)].field_type === "multiselect"
      ) {
        return;
      }

      // Pattern 2: field[index][subfield] (e.g., attribute_values[0][name]) - Check this FIRST
      let arrayMatch = key.match(/^(.+)\[(\d+)\]\[(\w+)\]$/);
      let arrayFieldName, arrayItemField, index;

      if (arrayMatch) {
        // Pattern 2: field[index][subfield]
        arrayFieldName = arrayMatch[1];
        index = parseInt(arrayMatch[2]);
        arrayItemField = arrayMatch[3];
        console.log(
          `🔍 Update - Pattern 2 match: ${key} -> ${arrayFieldName}[${index}].${arrayItemField}`,
        );
      } else {
        // Pattern 1: field[subfield] (e.g., warehouse_inventory[warehouse_id])
        arrayMatch = key.match(/^(.+)\[(\w+)\]$/);
        if (arrayMatch) {
          arrayFieldName = arrayMatch[1];
          arrayItemField = arrayMatch[2];
          index = 0; // Default to index 0
          // console.log(
          //   `🔍 Update - Pattern 1 match: ${key} -> ${arrayFieldName}[${index}].${arrayItemField}`,
          // );
        }
      }

      if (arrayMatch) {
        // Check if this is a valid array field in the schema
        // Check if it's an array type (Array.isArray(modelSchema[arrayFieldName].type))
        // console.log(
        //   `🔍 Update - Checking schema for ${arrayFieldName}:`,
        //   modelSchema[arrayFieldName],
        // );
        // console.log(
        //   `🔍 Update - Is array type:`,
        //   Array.isArray(modelSchema[arrayFieldName]?.type),
        // );

        if (
          modelSchema[arrayFieldName] &&
          Array.isArray(modelSchema[arrayFieldName].type)
        ) {
          if (!updateData[arrayFieldName]) {
            updateData[arrayFieldName] = [];
          }

          const value = req.body[key];

          // Ensure we have an object at this index
          if (!updateData[arrayFieldName][index]) {
            updateData[arrayFieldName][index] = {};
          }

          // Set the field value
          updateData[arrayFieldName][index][arrayItemField] = value;

          // If updating a nested array field, set last_updated if it exists in schema
          if (
            modelSchema[arrayFieldName].type[0] &&
            modelSchema[arrayFieldName].type[0].last_updated
          ) {
            updateData[arrayFieldName][index].last_updated = new Date();
          }

          // console.log(
          //   `✅ Update - Processed nested array field: ${key} -> ${arrayFieldName}[${index}].${arrayItemField} = ${value}`,
          // );
          // console.log(
          //   `🔍 Update - Current ${arrayFieldName} array:`,
          //   JSON.stringify(updateData[arrayFieldName], null, 2),
          // );

          // Remove the original key from req.body to prevent duplicate processing
          delete req.body[key];
        } else {
          // console.log(
          //   `⚠️ Update - Schema field not found or not array type: ${arrayFieldName}`,
          // );
        }
      }
    });

    // Automatically set updated_by if field exists and user is authenticated
    if (req.user && req.user._id && modelSchema.updated_by) {
      updateData.updated_by = req.user._id;
    }

    // Automatically set company_id if field exists and user has company_id
    if (req.user && req.user.company_id && modelSchema.company_id) {
      updateData.company_id = coalesceObjectId(req.user.company_id);
    }

    // console.log(`📝 Preparing data for ${modelName} update:`, {
    //   receivedFields: Object.keys(req.body),
    //   schemaFields: Object.keys(modelSchema),
    //   allowedFields:
    //     allowedFields.length > 0 ? allowedFields : "ALL (except password)",
    //   updateDataFields: Object.keys(updateData),
    // });

    // Run custom validation if provided
    if (customValidation) {
      const validationResult = await customValidation(
        updateData,
        modelSchema,
        existingRecord,
      );
      if (validationResult.error) {
        return {
          success: false,
          status: 400,
          ...validationResult,
        };
      }
    }

    // Handle image uploads for fields with field_type: "image"
    const imageFields = Object.keys(modelSchema).filter((field) => {
      const fieldConfig = modelSchema[field];
      return fieldConfig.field_type === "image";
    });

    // Run beforeUpdate hook if provided
    if (beforeUpdate) {
      await beforeUpdate(updateData, req, existingRecord);
    }

    console.log(`✅ Updating ${modelName} with ID ${recordId}:`, {
      ...updateData,
      password: updateData.password ? "[HIDDEN]" : undefined,
    });

    // When backfilling `createdAt`, Mongoose timestamp paths are immutable by default —
    // findByIdAndUpdate/$set silently drops them. Use the native collection API instead.
    const updateOptions = {
      new: true,
      runValidators: true,
      ...(session ? { session } : {}),
    };

    let updatedRecord;
    if (updateData.createdAt != null) {
      if (updateData.updatedAt == null && Model.schema.paths.updatedAt) {
        updateData.updatedAt = new Date();
      }
      const _id =
        existingRecord._id instanceof mongoose.Types.ObjectId
          ? existingRecord._id
          : new mongoose.Types.ObjectId(String(recordId));
      await Model.collection.updateOne(
        { _id },
        { $set: updateData },
        session ? { session } : {},
      );
      let reloadQ = Model.findById(_id);
      if (session) reloadQ = reloadQ.session(session);
      updatedRecord = await reloadQ;
    } else {
      updatedRecord = await Model.findByIdAndUpdate(
        recordId,
        { $set: updateData },
        updateOptions,
      );
    }

    if (
      modelName === "product" &&
      (updateData.product_image !== undefined ||
        updateData.multi_images !== undefined)
    ) {
      try {
        const { deleteOrphanedUploadFiles } = require("./productImageThumbnail");
        if (updateData.product_image !== undefined) {
          await deleteOrphanedUploadFiles(
            existingRecord.product_image,
            updateData.product_image,
          );
          if (
            existingRecord.product_image_thumbnail_url &&
            (require("./productImageThumbnail").localUploadKey(
              existingRecord.product_image,
            ) || String(existingRecord.product_image || "")) !==
              (require("./productImageThumbnail").localUploadKey(
                updateData.product_image,
              ) || String(updateData.product_image || ""))
          ) {
            await deleteOrphanedUploadFiles(
              existingRecord.product_image_thumbnail_url,
              null,
            );
          }
        }
        if (updateData.multi_images !== undefined) {
          await deleteOrphanedUploadFiles(
            existingRecord.multi_images,
            updateData.multi_images,
          );
        }
      } catch (delErr) {
        console.warn(
          "⚠️ Failed to delete orphaned product images:",
          delErr.message,
        );
      }

      const thumbFields = await buildProductThumbnailFields({
        product_image: updatedRecord.product_image,
        multi_images: updatedRecord.multi_images,
      });
      if (Object.keys(thumbFields).length) {
        Object.assign(updatedRecord, thumbFields);
        updatedRecord._syncingThumbnails = true;
        await updatedRecord.save(
          session ?
            { session, validateBeforeSave: false }
          : { validateBeforeSave: false },
        );
        updatedRecord._syncingThumbnails = false;
      }
    }

    // Handle image uploads for update
    for (const imageField of imageFields) {
      try {
        const uploaded = await handleImageUpload(
          req,
          imageField,
          modelName,
          recordId,
          {
            companyId:
              updatedRecord?.company_id ||
              existingRecord?.company_id ||
              req.user?.company_id ||
              req.body?.company_id,
          },
        );
        if (uploaded) {
          const expectsArray =
            Array.isArray(Model.schema.obj[imageField]?.type) ||
            Model.schema.paths[imageField]?.instance === "Array";
          const previousValue = existingRecord?.[imageField];
          const nextValue =
            expectsArray ?
              Array.isArray(uploaded) ?
                uploaded
              : [uploaded]
            : Array.isArray(uploaded) ? uploaded[0]
            : uploaded;

          try {
            const {
              deleteOrphanedUploadFiles,
              deleteLocalUploadFiles,
            } = require("./productImageThumbnail");
            if (expectsArray) {
              await deleteOrphanedUploadFiles(previousValue, nextValue);
            } else {
              const prev = String(previousValue || "").trim();
              const next = String(nextValue || "").trim();
              const { localUploadKey } = require("./productImageThumbnail");
              const prevKey = localUploadKey(prev) || prev;
              const nextKey = localUploadKey(next) || next;
              if (prev && prevKey !== nextKey) {
                const toDelete = [prev];
                if (
                  imageField === "product_image" &&
                  existingRecord?.product_image_thumbnail_url
                ) {
                  toDelete.push(existingRecord.product_image_thumbnail_url);
                }
                await deleteLocalUploadFiles(toDelete);
              }
            }
          } catch (delErr) {
            console.warn(
              `⚠️ Failed to delete previous ${imageField} files:`,
              delErr.message,
            );
          }

          updatedRecord[imageField] = nextValue;
          await updatedRecord.save(session ? { session } : {});
        }
      } catch (error) {
        console.error(
          `❌ Error uploading image for field ${imageField}:`,
          error,
        );
        // Continue with other fields even if one image upload fails
      }
    }

    // Run afterUpdate hook if provided
    if (afterUpdate) {
      await afterUpdate(updatedRecord, req, existingRecord, session);
    }

    // Prepare response data (exclude specified fields and transform image URLs)
    const responseData = { ...updatedRecord.toObject({ flattenMaps: true }) };
    excludeFields.forEach((field) => {
      delete responseData[field];
    });

    // Transform image URLs to full URLs
    const transformedData = transformImageUrls(responseData, Model, req);
    stripPasswordFieldsDeep(transformedData);

    return {
      success: true,
      status: 200,
      message: `${modelName} updated successfully`,
      data: transformedData,
    };
  } catch (error) {
    console.error("❌ Update error:", error);

    // Handle custom error handlers first
    if (errorHandlers[error.code]) {
      return errorHandlers[error.code](error);
    }

    // Handle specific error types
    switch (error.name) {
      case "ValidationError":
        return buildValidationFailurePayload(error);

      case "CastError":
        if (error.path === "_id") {
          return {
            success: false,
            status: 400,
            error: "Invalid ID format",
            details: "The provided ID is not in the correct format",
            message: "The provided ID is not in the correct format",
            type: "invalid_id",
          };
        }
        return {
          success: false,
          status: 400,
          error: "Invalid data type",
          details: `${error.path} should be ${error.kind}`,
          message: `${error.path} should be ${error.kind}`,
          type: "cast",
        };

      case "MongoError":
      case "MongoServerError":
        // Handle MongoDB specific errors
        switch (error.code) {
          case 11000:
            const duplicateField = Object.keys(error.keyPattern)[0];
            return {
              success: false,
              status: 409,
              error: "Duplicate entry",
              details: `${duplicateField} already exists`,
              type: "duplicate",
            };
          case 121:
            return {
              success: false,
              status: 400,
              error: "Document validation failed",
              details: error.errmsg,
              type: "document_validation",
            };
          default:
            return {
              success: false,
              status: 500,
              error: "Database error",
              details: error.message,
              type: "database",
            };
        }

      case "TypeError":
        return {
          success: false,
          status: 400,
          error: "Type error",
          details: error.message,
          type: "type",
        };

      case "ReferenceError":
        return {
          success: false,
          status: 500,
          error: "Reference error",
          details: error.message,
          type: "reference",
        };

      case "SyntaxError":
        return {
          success: false,
          status: 400,
          error: "Syntax error",
          details: error.message,
          type: "syntax",
        };

      case "RangeError":
        return {
          success: false,
          status: 400,
          error: "Range error",
          details: error.message,
          type: "range",
        };

      case "URIError":
        return {
          success: false,
          status: 400,
          error: "URI error",
          details: error.message,
          type: "uri",
        };

      case "EvalError":
        return {
          success: false,
          status: 500,
          error: "Evaluation error",
          details: error.message,
          type: "eval",
        };

      default:
        // Handle unknown errors
        {
          const httpHandled = responseFromExplicitHttpError(error);
          if (httpHandled) return httpHandled;
        }
        if (error.code) {
          // Handle HTTP status codes
          const statusCode =
            error.code >= 400 && error.code < 600 ? error.code : 500;
          return {
            success: false,
            status: statusCode,
            error: error.message || "Unknown error",
            details: error.stack,
            type: "unknown",
            code: error.code,
          };
        }

        // Handle network/connection errors
        if (error.message && error.message.includes("ECONNREFUSED")) {
          return {
            success: false,
            status: 503,
            error: "Database connection failed",
            details: "Unable to connect to database",
            type: "connection",
          };
        }

        if (error.message && error.message.includes("timeout")) {
          return {
            success: false,
            status: 408,
            error: "Request timeout",
            details: "Operation timed out",
            type: "timeout",
          };
        }

        // Handle memory errors
        if (error.message && error.message.includes("ENOMEM")) {
          return {
            success: false,
            status: 507,
            error: "Insufficient storage",
            details: "Server is out of memory",
            type: "memory",
          };
        }

        // Handle file system errors
        if (error.code && error.code.startsWith("ENOENT")) {
          return {
            success: false,
            status: 500,
            error: "File not found",
            details: "Required file or directory not found",
            type: "file_system",
          };
        }

        // Generic error handler — always expose the real message; append stack in development
        {
          const msg =
            (
              error &&
              typeof error.message === "string" &&
              error.message.trim().length > 0
            ) ?
              error.message.trim()
            : String(error);
          return {
            success: false,
            status: 500,
            error: msg,
            details:
              process.env.NODE_ENV === "development" && error.stack ?
                `${msg}\n${error.stack}`
              : msg,
            type: "internal",
            timestamp: new Date().toISOString(),
          };
        }
    }
  }
};

/** Rows that are not soft-deleted (`deletedAt` null or unset). */
function activeNotDeletedCriteria() {
  return { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] };
}

/**
 * Soft-delete any model row that defines `deletedAt` on its schema.
 * Sets `deletedAt` to now; when the schema has `status` with `inactive`, sets `status: "inactive"`.
 *
 * @param {import("express").Request} req
 * @param {string} controllerName - Model/controller name (e.g. `"blog"`, `"expense"`)
 * @param {Object} [options]
 * @param {string} [options.idParam="id"] - URL param holding the record id
 * @param {Object} [options.filter={}] - Extra find filters (e.g. `{ company_id }`)
 * @param {string[]} [options.excludeFields=[]] - Fields omitted from the response payload
 * @param {boolean} [options.requireNotDeleted=true] - Only match rows not already soft-deleted
 * @param {boolean} [options.setStatusInactive=true] - Set `status: "inactive"` when enum allows it
 * @param {Date|string|null} [options.deletedAt] - Override timestamp (default: `new Date()`)
 * @param {(existing: import("mongoose").Document, req: import("express").Request) => void|Promise<void>} [options.beforeSoftDelete]
 * @param {(record: import("mongoose").Document, req: import("express").Request, existing: import("mongoose").Document, session?: import("mongoose").ClientSession|null) => void|Promise<void>} [options.afterSoftDelete]
 * @param {import("mongoose").ClientSession|null} [options.session]
 * @returns {Promise<{success: boolean, status: number, data?: object, message?: string, error?: string, details?: unknown, type?: string}>}
 */
const handleGenericSoftDelete = async (req, controllerName, options = {}) => {
  const modelName =
    controllerName && controllerName.trim() !== "" ?
      controllerName
    : getControllerName();

  if (!modelName) {
    return {
      success: false,
      status: 500,
      error: "Controller name is required",
      details: "Please provide the controller name as the second parameter",
      type: "configuration",
    };
  }

  const {
    idParam = "id",
    excludeFields = [],
    filter = {},
    requireNotDeleted = true,
    setStatusInactive = true,
    deletedAt: deletedAtOverride,
    beforeSoftDelete = null,
    afterSoftDelete = null,
    errorHandlers = {},
    session = null,
  } = options;

  const recordId = req.params[idParam];
  if (!recordId) {
    return {
      success: false,
      status: 400,
      error: "Record ID is required",
      details: `Please provide ${idParam} in the URL parameters`,
      type: "missing_id",
    };
  }

  try {
    const Model = getModelFromController(modelName);
    const modelSchema = Model.schema.obj;

    if (!modelSchema.deletedAt) {
      return {
        success: false,
        status: 400,
        error: "Soft delete not supported",
        details: `${modelName} schema has no deletedAt field`,
        type: "configuration",
      };
    }

    const baseCriteria = { _id: recordId, ...filter };
    const findCriteria =
      requireNotDeleted ?
        { $and: [baseCriteria, activeNotDeletedCriteria()] }
      : baseCriteria;

    let existingQ = Model.findOne(findCriteria);
    if (session) existingQ = existingQ.session(session);
    const existingRecord = await existingQ;
    if (!existingRecord) {
      return {
        success: false,
        status: 404,
        error: "Record not found",
        details: `${modelName} with ID ${recordId} not found or already deleted`,
        type: "not_found",
      };
    }

    const deletedAt =
      deletedAtOverride != null ? new Date(deletedAtOverride) : new Date();
    if (Number.isNaN(deletedAt.getTime())) {
      return {
        success: false,
        status: 400,
        error: "Invalid deletedAt",
        details: "deletedAt must be a valid date",
        type: "validation",
      };
    }

    const updateData = { deletedAt };

    const statusEnum = modelSchema.status?.enum;
    if (
      setStatusInactive &&
      modelSchema.status &&
      Array.isArray(statusEnum) &&
      statusEnum.includes("inactive")
    ) {
      updateData.status = "inactive";
    }

    if (req.user && req.user._id && modelSchema.updated_by) {
      updateData.updated_by = req.user._id;
    }

    if (beforeSoftDelete) {
      await beforeSoftDelete(existingRecord, req);
    }

    const updatedRecord = await Model.findByIdAndUpdate(recordId, updateData, {
      new: true,
      runValidators: true,
      ...(session ? { session } : {}),
    });

    if (!updatedRecord) {
      return {
        success: false,
        status: 404,
        error: "Record not found",
        details: `${modelName} with ID ${recordId} not found`,
        type: "not_found",
      };
    }

    if (afterSoftDelete) {
      await afterSoftDelete(updatedRecord, req, existingRecord, session);
    }

    const responseData = { ...updatedRecord.toObject({ flattenMaps: true }) };
    excludeFields.forEach((field) => {
      delete responseData[field];
    });

    const transformedData = transformImageUrls(responseData, Model, req);
    stripPasswordFieldsDeep(transformedData);

    return {
      success: true,
      status: 200,
      message: `${modelName} deleted successfully`,
      data: transformedData,
    };
  } catch (error) {
    console.error("❌ Soft delete error:", error);

    if (errorHandlers[error.code]) {
      return errorHandlers[error.code](error);
    }

    switch (error.name) {
      case "ValidationError": {
        return buildValidationFailurePayload(error);
      }

      case "CastError":
        if (error.path === "_id") {
          return {
            success: false,
            status: 400,
            error: "Invalid ID format",
            details: "The provided ID is not valid",
            type: "invalid_id",
          };
        }
        return {
          success: false,
          status: 400,
          error: "Invalid data type",
          details: `${error.path} should be ${error.kind}`,
          type: "cast",
        };

      default: {
        const httpHandled = responseFromExplicitHttpError(error);
        if (httpHandled) return httpHandled;

        const msg =
          (
            error &&
            typeof error.message === "string" &&
            error.message.trim().length > 0
          ) ?
            error.message.trim()
          : String(error);
        return {
          success: false,
          status: 500,
          error: msg,
          details:
            process.env.NODE_ENV === "development" && error.stack ?
              `${msg}\n${error.stack}`
            : msg,
          type: "internal",
          timestamp: new Date().toISOString(),
        };
      }
    }
  }
};

/**
 * Restore a soft-deleted row: `deletedAt` back to null, `status` to `active` when the schema allows it.
 */
const handleGenericRestore = async (req, controllerName, options = {}) => {
  const modelName =
    controllerName && controllerName.trim() !== "" ?
      controllerName
    : getControllerName();

  if (!modelName) {
    return {
      success: false,
      status: 500,
      error: "Controller name is required",
      details: "Please provide the controller name as the second parameter",
      type: "configuration",
    };
  }

  const {
    idParam = "id",
    excludeFields = [],
    filter = {},
    afterRestore = null,
    errorHandlers = {},
    session = null,
  } = options;

  const recordId = req.params[idParam];
  if (!recordId) {
    return {
      success: false,
      status: 400,
      error: "Record ID is required",
      details: `Please provide ${idParam} in the URL parameters`,
      type: "missing_id",
    };
  }

  try {
    const Model = getModelFromController(modelName);
    const modelSchema = Model.schema.obj;

    if (!modelSchema.deletedAt) {
      return {
        success: false,
        status: 400,
        error: "Restore not supported",
        details: `${modelName} schema has no deletedAt field`,
        type: "configuration",
      };
    }

    const findCriteria = {
      $and: [
        { _id: recordId, ...filter },
        { deletedAt: { $exists: true, $ne: null } },
      ],
    };

    let existingQ = Model.findOne(findCriteria);
    if (session) existingQ = existingQ.session(session);
    const existingRecord = await existingQ;
    if (!existingRecord) {
      return {
        success: false,
        status: 404,
        error: "Record not found",
        details: `${modelName} with ID ${recordId} not found or not deleted`,
        type: "not_found",
      };
    }

    const updateData = { deletedAt: null };
    const statusEnum = modelSchema.status?.enum;
    if (
      modelSchema.status &&
      Array.isArray(statusEnum) &&
      statusEnum.includes("active")
    ) {
      updateData.status = "active";
    }

    if (req.user && req.user._id && modelSchema.updated_by) {
      updateData.updated_by = req.user._id;
    }

    const updatedRecord = await Model.findByIdAndUpdate(recordId, updateData, {
      new: true,
      runValidators: true,
      ...(session ? { session } : {}),
    });

    if (!updatedRecord) {
      return {
        success: false,
        status: 404,
        error: "Record not found",
        details: `${modelName} with ID ${recordId} not found`,
        type: "not_found",
      };
    }

    if (afterRestore) {
      await afterRestore(updatedRecord, req, existingRecord, session);
    }

    const responseData = { ...updatedRecord.toObject({ flattenMaps: true }) };
    excludeFields.forEach((field) => {
      delete responseData[field];
    });

    const transformedData = transformImageUrls(responseData, Model, req);
    stripPasswordFieldsDeep(transformedData);

    return {
      success: true,
      status: 200,
      message: `${modelName} restored successfully`,
      data: transformedData,
    };
  } catch (error) {
    console.error("❌ Restore error:", error);

    if (errorHandlers[error.code]) {
      return errorHandlers[error.code](error);
    }

    switch (error.name) {
      case "CastError":
        if (error.path === "_id") {
          return {
            success: false,
            status: 400,
            error: "Invalid ID format",
            details: "The provided ID is not valid",
            type: "invalid_id",
          };
        }
        return {
          success: false,
          status: 400,
          error: "Invalid data type",
          details: `${error.path} should be ${error.kind}`,
          type: "cast",
        };

      default: {
        const httpHandled = responseFromExplicitHttpError(error);
        if (httpHandled) return httpHandled;

        const msg =
          (
            error &&
            typeof error.message === "string" &&
            error.message.trim().length > 0
          ) ?
            error.message.trim()
          : String(error);
        return {
          success: false,
          status: 500,
          error: msg,
          details:
            process.env.NODE_ENV === "development" && error.stack ?
              `${msg}\n${error.stack}`
            : msg,
          type: "internal",
          timestamp: new Date().toISOString(),
        };
      }
    }
  }
};

/** @deprecated Use `handleGenericSoftDelete` — same implementation. */
const handleGenericDelete = handleGenericSoftDelete;

/** Comma-separated query values → ObjectIds (`include_id`, `exclude_id`, etc.). */
function parseObjectIdListFromQuery(raw) {
  if (raw == null || raw === "") return [];
  const parts = Array.isArray(raw) ? raw : String(raw).split(",");
  return parts.map((p) => coalesceObjectId(String(p).trim())).filter(Boolean);
}

const INCLUDE_EXCLUDE_ID_QUERY_KEYS = [
  "include_id",
  "include_ids",
  "include_account_id",
  "include_account_ids",
  "exclude_id",
  "exclude_ids",
  "exclude_account_id",
  "exclude_account_ids",
  "remove_account_id",
];

/**
 * Apply `include_id` / `exclude_id` (and account_* aliases) on a Mongo filter.
 * - **exclude**: `_id` `$nin`
 * - **include**: `$or` [current query constraints, `{ _id: { $in } }]` so a selected row
 *   still appears when it fails `status` / `account_type` (edit forms).
 * Tenant scope keys (`deletedAt`, `company_id`, `branch_id`) stay on the root filter.
 */
function applyIncludeExcludeIdQueryFilter(filter, query = {}) {
  const includeIds = parseObjectIdListFromQuery(
    query.include_id ??
      query.include_ids ??
      query.include_account_id ??
      query.include_account_ids,
  );
  const excludeIds = parseObjectIdListFromQuery(
    query.exclude_id ??
      query.exclude_ids ??
      query.exclude_account_id ??
      query.exclude_account_ids ??
      query.remove_account_id,
  );

  if (!includeIds.length && !excludeIds.length) {
    return filter;
  }

  const out = { ...filter };
  const scopeKeys = new Set([
    "deletedAt",
    "company_id",
    "branch_id",
    "$and",
    "$or",
  ]);
  const andParts = Array.isArray(out.$and) ? [...out.$and] : [];
  delete out.$and;
  const typeMatch = {};

  for (const [key, value] of Object.entries(out)) {
    if (scopeKeys.has(key)) continue;
    typeMatch[key] = value;
    delete out[key];
  }

  if (includeIds.length > 0) {
    andParts.push({
      $or: [
        Object.keys(typeMatch).length > 0 ?
          typeMatch
        : { _id: { $exists: true } },
        { _id: { $in: includeIds } },
      ],
    });
  } else if (Object.keys(typeMatch).length > 0) {
    Object.assign(out, typeMatch);
  }

  const uniqueExclude = [
    ...new Map(excludeIds.map((id) => [String(id), id])).values(),
  ];
  if (uniqueExclude.length > 0) {
    andParts.push({ _id: { $nin: uniqueExclude } });
  }

  if (andParts.length > 0) {
    out.$and = andParts;
  }

  return out;
}

/**
 * Escape regex metacharacters in a user-provided search string (safe $regex).
 */
function escapeRegexForSearch(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SEARCH_SKIP_FIELD_NAMES = new Set([
  "_id",
  "__v",
  "password",
  "deletedAt",
  "createdAt",
  "updatedAt",
  "created_by",
  "updated_by",
  /** Balances/amounts are numeric but not typical list search targets (use ?searchFields=). */
  "initial_balance",
]);

const SEARCHABLE_NUMBER_INSTANCES = new Set(["Number", "Decimal128"]);

/**
 * String schema fields that are often stored as numbers in Mongo
 * (barcode imports, numeric SKUs). `{ $regex, $options }` on those
 * values throws "Can't use $options with int/long".
 */
const MIXED_STRING_NUMBER_SEARCH_FIELDS = new Set([
  "barcode",
  "sku",
  "product_code",
]);

function buildMixedTypeTextSearchClauses(
  field,
  searchTerm,
  escaped,
  { numericSchema = false } = {},
) {
  const clauses = [
    {
      $expr: {
        $regexMatch: {
          input: {
            $trim: {
              input: { $toString: { $ifNull: [`$${field}`, ""] } },
            },
          },
          regex: escaped,
          options: "i",
        },
      },
    },
  ];
  const trimmed = String(searchTerm ?? "").trim();
  // Raw string equality only for String schema fields; on Number fields Mongoose
  // would try to cast e.g. "shakoor" to a number and fail the whole query.
  if (trimmed && !numericSchema) {
    clauses.push({ [field]: trimmed });
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num)) {
      clauses.push({ [field]: num });
    }
  }
  return clauses;
}

/**
 * Top-level string and number fields on a Mongoose schema (for generic text search).
 */
function getDefaultSearchFieldsFromModel(Model) {
  const paths = Model.schema?.paths || {};
  return Object.keys(paths).filter((key) => {
    if (SEARCH_SKIP_FIELD_NAMES.has(key)) return false;
    const inst = paths[key]?.instance;
    return inst === "String" || SEARCHABLE_NUMBER_INSTANCES.has(inst);
  });
}

/**
 * Build one $or branch for a schema field (regex on strings; digit substring on numbers).
 * ObjectId fields (`_id`, refs) use exact match when the term is a 24-char hex id.
 */
function buildSearchOrClause(field, searchTerm, escaped, schemaPath) {
  const mongoose = require("mongoose");
  const inst = schemaPath?.instance;
  const isObjectIdField =
    field === "_id" ||
    inst === "ObjectId" ||
    inst === "ObjectID";

  if (isObjectIdField) {
    const str = String(searchTerm ?? "").trim();
    if (!(mongoose.Types.ObjectId.isValid(str) && str.length === 24)) {
      return [];
    }
    return [{ [field]: new mongoose.Types.ObjectId(str) }];
  }

  if (
    SEARCHABLE_NUMBER_INSTANCES.has(inst) ||
    MIXED_STRING_NUMBER_SEARCH_FIELDS.has(field)
  ) {
    return buildMixedTypeTextSearchClauses(field, searchTerm, escaped, {
      numericSchema: SEARCHABLE_NUMBER_INSTANCES.has(inst),
    });
  }
  return [{ [field]: { $regex: escaped, $options: "i" } }];
}

/**
 * AND-combines an existing filter with a case-insensitive $or across string/number fields.
 * When the search term is a Mongo ObjectId, also matches `_id` (and listed ObjectId fields).
 * `extraOrClauses` are OR-ed in as well (e.g. `{ customer_id: { $in: ids } }` for related docs).
 */
function mergeSearchIntoFilter(
  filter,
  searchTerm,
  searchFields,
  Model = null,
  extraOrClauses = [],
) {
  if (!searchTerm || !searchFields.length) {
    return { ...filter };
  }
  const mongoose = require("mongoose");
  const escaped = escapeRegexForSearch(searchTerm);
  const paths = Model?.schema?.paths || {};
  const orClauses = [];
  const fields = [...searchFields];

  // Always allow document lookup by id when the term looks like an ObjectId.
  const trimmed = String(searchTerm ?? "").trim();
  if (
    mongoose.Types.ObjectId.isValid(trimmed) &&
    trimmed.length === 24 &&
    !fields.includes("_id")
  ) {
    fields.push("_id");
  }

  for (const field of fields) {
    orClauses.push(
      ...buildSearchOrClause(field, searchTerm, escaped, paths[field]),
    );
  }
  if (Array.isArray(extraOrClauses)) {
    orClauses.push(...extraOrClauses.filter(Boolean));
  }
  if (orClauses.length === 0) {
    return { ...filter };
  }
  return {
    $and: [filter, { $or: orClauses }],
  };
}

/** Parse `?searchFields=a,b,c` for handleGenericGetAll */
function parseSearchFieldsFromQuery(value) {
  if (value == null || String(value).trim() === "") return null;
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const QUERY_KEYS_SKIP_POPULATE_TRUE = new Set([
  "limit",
  "skip",
  "search",
  "searchFields",
  "populate",
  "sort",
  "sortBy",
  "sortOrder",
  "page",
  "deleted",
]);

function isPopulateablePath(Model, fieldName) {
  const p = Model.schema.path(fieldName);
  if (!p) return false;
  if (p.options && (p.options.ref || p.options.refPath)) return true;
  if (
    p.instance === "Array" &&
    p.caster &&
    p.caster.options &&
    (p.caster.options.ref || p.caster.options.refPath)
  ) {
    return true;
  }
  return false;
}

/** Polymorphic ref under `reference_id`; Mongoose does not populate refPath here — see hydrateTransactionPolymorphicRef. */
const TRANSACTION_POLY_REF_PATH = "reference_id.ref_id";

function mapTransactionPopulatePath(field) {
  if (field === "ref_id") {
    return TRANSACTION_POLY_REF_PATH;
  }
  return field;
}

function isPlainObjectIdOnly(val) {
  const mongoose = require("mongoose");
  if (val == null) return true;
  if (mongoose.isValidObjectId(val)) return true;
  if (val._bsontype === "ObjectId" || val.constructor?.name === "ObjectId") {
    return true;
  }
  return false;
}

async function hydrateTransactionPolymorphicRef(data) {
  const mongoose = require("mongoose");
  const ref = data?.reference_id;
  if (!ref || !ref.module || ref.ref_id == null) {
    return;
  }
  if (!isPlainObjectIdOnly(ref.ref_id)) {
    return;
  }

  const TransactionModel = require("../models/transaction");
  const allowed = TransactionModel.TRANSACTION_REFERENCE_MODULES;
  if (!Array.isArray(allowed) || !allowed.includes(ref.module)) {
    return;
  }

  let RefModel;
  try {
    RefModel = mongoose.model(ref.module);
  } catch {
    return;
  }

  const doc = await RefModel.findById(ref.ref_id).lean();
  if (doc) {
    ref.ref_id = { ...doc };
  }
}

/** Split populate list: Mongoose paths vs transaction polymorphic ref (manual hydrate). */
function normalizeTransactionPopulateList(modelName, populate) {
  if (!Array.isArray(populate)) {
    return { mongoosePopulate: populate || [], shouldHydrateTxPolyRef: false };
  }
  if (modelName !== "transaction") {
    return { mongoosePopulate: populate, shouldHydrateTxPolyRef: false };
  }
  const expanded = populate.map((p) => {
    if (typeof p === "string") {
      return mapTransactionPopulatePath(p);
    }
    if (typeof p === "object" && p && p.path === "ref_id") {
      return { ...p, path: TRANSACTION_POLY_REF_PATH };
    }
    return p;
  });
  const shouldHydrateTxPolyRef = expanded.some(
    (p) =>
      p === TRANSACTION_POLY_REF_PATH ||
      (typeof p === "object" && p && p.path === TRANSACTION_POLY_REF_PATH),
  );
  let mongoosePopulate =
    shouldHydrateTxPolyRef ?
      expanded.filter(
        (p) =>
          p !== TRANSACTION_POLY_REF_PATH &&
          !(typeof p === "object" && p && p.path === TRANSACTION_POLY_REF_PATH),
      )
    : expanded;

  if (shouldHydrateTxPolyRef && modelName === "transaction") {
    const TxModel = getModelFromController(modelName);
    const hasAccount = mongoosePopulate.some(
      (p) =>
        p === "account_id" ||
        (typeof p === "object" && p && p.path === "account_id"),
    );
    if (!hasAccount && isPopulateablePath(TxModel, "account_id")) {
      mongoosePopulate = [...mongoosePopulate, "account_id"];
    }
  }

  return { mongoosePopulate, shouldHydrateTxPolyRef };
}

/**
 * Parse one `populate` query segment. Supports optional field projection:
 * - `vendor_id` → populate full ref
 * - `vendor_id:name` or `vendor_id:name,email` → `{ path, select }` (`_id` is still returned by Mongoose unless excluded)
 */
function parsePopulateQuerySegment(segment, modelName) {
  const raw = String(segment).trim();
  if (!raw) return null;
  const colon = raw.indexOf(":");
  let pathPart = raw;
  let selectPart = "";
  if (colon > 0 && colon < raw.length - 1) {
    pathPart = raw.slice(0, colon).trim();
    selectPart = raw.slice(colon + 1).trim();
  }
  const path =
    modelName === "transaction" ?
      mapTransactionPopulatePath(pathPart)
    : pathPart;
  if (!path) return null;
  if (!selectPart) {
    return { kind: "path", path };
  }
  const select = selectPart
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .join(" ");
  if (!select) {
    return { kind: "path", path };
  }
  return { kind: "spec", path, select };
}

function populateEntryFromParsed(Model, parsed) {
  if (!parsed || parsed.kind === "path") {
    const path = parsed?.path;
    if (!path || !isPopulateablePath(Model, path)) return null;
    return path;
  }
  if (
    parsed.kind === "spec" &&
    parsed.path &&
    isPopulateablePath(Model, parsed.path)
  ) {
    return { path: parsed.path, select: parsed.select };
  }
  return null;
}

/**
 * Build populate list from query:
 * - ?populate=created_by,company_id
 * - ?populate=vendor_id:name (only `name` (+ _id) on populated vendor user)
 * - ?created_by=true (any top-level ref/array-of-refs path; value must be true / "true" / "1")
 * - transaction: ?populate=ref_id → reference_id.ref_id (order, etc.); account_id is auto-added when ref_id is requested
 */
function buildPopulateFromQuery(query, modelName) {
  const Model = getModelFromController(modelName);
  const populate = [];
  const seen = new Set();

  const pop = query.populate;
  if (pop != null && String(pop).trim() !== "") {
    const segments = Array.isArray(pop) ? pop : String(pop).split(",");
    segments
      .map((s) => String(s).trim())
      .filter(Boolean)
      .forEach((segment) => {
        const parsed = parsePopulateQuerySegment(segment, modelName);
        const entry = populateEntryFromParsed(Model, parsed);
        if (!entry) return;
        const key = typeof entry === "string" ? entry : entry.path;
        if (seen.has(key)) return;
        populate.push(entry);
        seen.add(key);
      });
  }

  Object.keys(query).forEach((key) => {
    if (QUERY_KEYS_SKIP_POPULATE_TRUE.has(key)) return;
    const val = query[key];
    if (val !== true && val !== "true" && val !== "1") return;
    const pathKey =
      modelName === "transaction" ? mapTransactionPopulatePath(key) : key;
    if (seen.has(pathKey)) return;
    if (isPopulateablePath(Model, pathKey)) {
      populate.push(pathKey);
      seen.add(pathKey);
    }
  });

  if (
    modelName === "transaction" &&
    populate.includes(TRANSACTION_POLY_REF_PATH) &&
    !seen.has("account_id") &&
    isPopulateablePath(Model, "account_id")
  ) {
    populate.push("account_id");
    seen.add("account_id");
  }

  return populate;
}

/**
 * True when ?key=true|"true"|"1" only requests populate for that ref path (see buildPopulateFromQuery),
 * and must not be merged into the MongoDB filter as a literal value.
 */
function shouldTreatQueryKeyAsPopulateOnly(Model, modelName, key, rawVal) {
  if (!Model || modelName == null || modelName === "") return false;
  if (QUERY_KEYS_SKIP_POPULATE_TRUE.has(key)) return false;
  if (Array.isArray(rawVal)) return false;
  if (rawVal !== true && rawVal !== "true" && rawVal !== "1") return false;
  const pathKey =
    modelName === "transaction" ? mapTransactionPopulatePath(key) : key;
  return isPopulateablePath(Model, pathKey);
}

/**
 * Generic get all records function that works with any model
 * @param {Object} req - Express request object
 * @param {string} controllerName - The name of the controller/model (optional, auto-detected if not provided)
 * @param {Object} options - Additional options
 * @param {string} [options.search] - Optional text search (combined with filter via $and + $or regex on string fields)
 * @param {string[]} [options.searchFields] - Fields to search; if omitted with search set, uses top-level string schema fields
 * @returns {Promise} Express response
 */
const handleGenericGetAll = async (
  req,
  controllerName = null,
  options = {},
) => {
  // Auto-detect controller name if not provided or empty
  const modelName =
    controllerName && controllerName.trim() !== "" ?
      controllerName
    : getControllerName();

  if (!modelName) {
    return {
      success: false,
      status: 500,
      error: "Controller name is required",
      details: "Please provide the controller name as the third parameter",
      type: "configuration",
    };
  }

  const {
    excludeFields = [], // Fields to exclude from response
    populate = [], // Fields to populate (array of field names)
    sort = { createdAt: -1 }, // Sort options
    limit = null, // Limit number of records
    skip = 0, // Skip number of records (for pagination)
    filter = {}, // Filter conditions
    errorHandlers = {}, // Custom error handlers
    search = null,
    searchFields: searchFieldsOption = null,
    /** Extra $or clauses applied only when a search term is present. */
    searchExtraOrClauses = [],
    /** If set, run aggregation: $match → $sort (optional) → $group → $sort → skip/limit. Value is the body of the $group stage (must include _id). */
    group = null,
    /** Sort applied after $group (default { _id: -1 }). */
    groupSort = { _id: -1 },
  } = options;

  try {
    // Dynamically get the model
    const Model = getModelFromController(modelName);

    const { mongoosePopulate: populateForMongoose, shouldHydrateTxPolyRef } =
      normalizeTransactionPopulateList(modelName, populate);

    const searchFromOptions =
      search == null ? ""
      : typeof search === "string" ? search.trim()
      : String(search).trim();
    const searchFromQuery =
      req.query && req.query.search != null ?
        String(req.query.search).trim()
      : "";
    const searchTerm = searchFromOptions || searchFromQuery;

    let searchFields =
      Array.isArray(searchFieldsOption) ?
        searchFieldsOption.filter(Boolean)
      : [];
    if (searchFields.length === 0 && req.query && req.query.searchFields) {
      const parsed = parseSearchFieldsFromQuery(req.query.searchFields);
      if (parsed && parsed.length > 0) {
        searchFields = parsed;
      }
    }
    if (searchTerm && searchFields.length === 0) {
      searchFields = getDefaultSearchFieldsFromModel(Model);
    }

    const mongoFilter =
      searchTerm && searchFields.length > 0 ?
        mergeSearchIntoFilter(
          filter,
          searchTerm,
          searchFields,
          Model,
          searchExtraOrClauses,
        )
      : { ...filter };

    // console.log(
    //   `🔍 Fetching all ${modelName} records with filter:`,
    //   mongoFilter,
    // );

    const useGroupAggregation =
      group &&
      typeof group === "object" &&
      Object.keys(group).length > 0 &&
      group._id !== undefined;

    if (useGroupAggregation) {
      if (populate && populate.length > 0) {
        return {
          success: false,
          status: 400,
          error: "populate is not supported together with group aggregation",
          type: "validation",
        };
      }

      const pipeline = [{ $match: mongoFilter }];

      if (sort && typeof sort === "object" && Object.keys(sort).length > 0) {
        pipeline.push({ $sort: sort });
      }

      pipeline.push({ $group: group });

      if (
        groupSort &&
        typeof groupSort === "object" &&
        Object.keys(groupSort).length > 0
      ) {
        pipeline.push({ $sort: groupSort });
      }

      const countPipeline = [
        { $match: mongoFilter },
        { $group: { _id: group._id } },
        { $count: "total" },
      ];
      const countAgg = await Model.aggregate(countPipeline);
      const totalCount = countAgg[0]?.total ?? 0;

      if (skip > 0) {
        pipeline.push({ $skip: skip });
      }
      if (limit != null && limit > 0) {
        pipeline.push({ $limit: limit });
      }

      const records = await Model.aggregate(pipeline);

      const isLikelyDocArray = (arr) => {
        if (!Array.isArray(arr) || arr.length === 0) {
          return false;
        }
        const first = arr[0];
        return (
          first !== null &&
          typeof first === "object" &&
          !Array.isArray(first) &&
          first._id !== undefined
        );
      };

      const responseData = records.map((doc) => {
        const shaped = { ...doc };
        for (const key of Object.keys(shaped)) {
          const val = shaped[key];
          if (!isLikelyDocArray(val)) {
            continue;
          }
          shaped[key] = val.map((item) => {
            const data = { ...item };
            excludeFields.forEach((field) => {
              delete data[field];
            });
            const t = transformImageUrls(data, Model, req);
            stripPasswordFieldsDeep(t);
            return t;
          });
        }
        stripPasswordFieldsDeep(shaped);
        return shaped;
      });

      // console.log(
      //   `✅ Successfully fetched ${responseData.length} grouped ${modelName} records`,
      // );

      return {
        success: true,
        status: 200,
        data: responseData,
        grouped: true,
        pagination: {
          total: totalCount,
          count: responseData.length,
          skip: skip,
          limit: limit,
        },
      };
    }

    // Build query
    let query = Model.find(mongoFilter);

    // Add population if specified
    if (populateForMongoose && populateForMongoose.length > 0) {
      populateForMongoose.forEach((field) => {
        if (typeof field === "string") {
          query = query.populate(field);
        } else if (field && typeof field === "object" && field.path) {
          query = query.populate(field);
        }
      });
    }

    // Add sorting
    if (sort) {
      query = query.sort(sort);
    }

    // Add pagination
    if (skip > 0) {
      query = query.skip(skip);
    }

    if (limit) {
      query = query.limit(limit);
    }

    // Execute query
    const records = await query;

    // Get total count for pagination info
    const totalCount = await Model.countDocuments(mongoFilter);

    // Prepare response data (exclude specified fields and transform image URLs)
    const responseData = await Promise.all(
      records.map(async (record) => {
        const data = { ...record.toObject({ flattenMaps: true }) };
        excludeFields.forEach((field) => {
          delete data[field];
        });
        if (shouldHydrateTxPolyRef) {
          await hydrateTransactionPolymorphicRef(data);
        }
        const t = transformImageUrls(data, Model, req);
        stripPasswordFieldsDeep(t);
        return t;
      }),
    );

    // console.log(
    //   `✅ Successfully fetched ${responseData.length} ${modelName} records`,
    // );

    return {
      success: true,
      status: 200,
      data: responseData,
      pagination: {
        total: totalCount,
        count: responseData.length,
        skip: skip,
        limit: limit,
      },
    };
  } catch (error) {
    console.error("❌ Get all error:", error);

    // Handle custom error handlers first
    if (errorHandlers[error.code]) {
      return errorHandlers[error.code](error);
    }

    // Handle specific error types
    switch (error.name) {
      case "CastError":
        return {
          success: false,
          status: 400,
          error: "Invalid data type",
          details: `${error.path} should be ${error.kind}`,
          type: "cast",
        };

      case "MongoError":
      case "MongoServerError":
        return {
          success: false,
          status: 500,
          error: "Database error",
          details: error.message,
          type: "database",
        };

      case "TypeError":
        return {
          success: false,
          status: 400,
          error: "Type error",
          details: error.message,
          type: "type",
        };

      case "ReferenceError":
        return {
          success: false,
          status: 500,
          error: "Reference error",
          details: error.message,
          type: "reference",
        };

      default:
        // Handle unknown errors
        {
          const httpHandled = responseFromExplicitHttpError(error);
          if (httpHandled) return httpHandled;
        }
        if (error.code) {
          // Handle HTTP status codes
          const statusCode =
            error.code >= 400 && error.code < 600 ? error.code : 500;
          return {
            success: false,
            status: statusCode,
            error: error.message || "Unknown error",
            details: error.stack,
            type: "unknown",
            code: error.code,
          };
        }

        // Handle network/connection errors
        if (error.message && error.message.includes("ECONNREFUSED")) {
          return {
            success: false,
            status: 503,
            error: "Database connection failed",
            details: "Unable to connect to database",
            type: "connection",
          };
        }

        // Generic error handler — always expose the real message; append stack in development
        {
          const msg =
            (
              error &&
              typeof error.message === "string" &&
              error.message.trim().length > 0
            ) ?
              error.message.trim()
            : String(error);
          return {
            success: false,
            status: 500,
            error: msg,
            details:
              process.env.NODE_ENV === "development" && error.stack ?
                `${msg}\n${error.stack}`
              : msg,
            type: "internal",
            timestamp: new Date().toISOString(),
          };
        }
    }
  }
};

/**
 * Generic get by ID function that works with any model
 * @param {Object} req - Express request object
 * @param {string} controllerName - The name of the controller/model (optional, auto-detected if not provided)
 * @param {Object} options - Additional options
 * @returns {Promise} Express response
 */
const handleGenericGetById = async (
  req,
  controllerName = null,
  options = {},
) => {
  // Auto-detect controller name if not provided or empty
  const modelName =
    controllerName && controllerName.trim() !== "" ?
      controllerName
    : getControllerName();

  if (!modelName) {
    return {
      success: false,
      status: 500,
      error: "Controller name is required",
      details: "Please provide the controller name as the third parameter",
      type: "configuration",
    };
  }

  const {
    idParam = "id", // URL parameter name for ID (default: 'id')
    excludeFields = [], // Fields to exclude from response
    populate = [], // Fields to populate (array of field names)
    filter = {}, // Additional filters (e.g., { company_id: req.user.company_id })
    errorHandlers = {}, // Custom error handlers
    session = null, // Optional MongoDB client session (caller-owned transaction)
  } = options;

  // Get ID from URL parameters
  const recordId = req.params[idParam];
  if (!recordId) {
    return {
      success: false,
      status: 400,
      error: "Record ID is required",
      details: `Please provide ${idParam} in the URL parameters`,
      type: "missing_id",
    };
  }

  try {
    // Dynamically get the model
    const Model = getModelFromController(modelName);

    const { mongoosePopulate: populateForMongoose, shouldHydrateTxPolyRef } =
      normalizeTransactionPopulateList(modelName, populate);

    // console.log(`🔍 Fetching ${modelName} with ID: ${recordId}`);

    // Build query
    let query = Model.findOne({ _id: recordId, ...filter });
    if (session) {
      query = query.session(session);
    }

    // Add population if specified
    if (populateForMongoose && populateForMongoose.length > 0) {
      populateForMongoose.forEach((field) => {
        if (typeof field === "string") {
          query = query.populate(field);
        } else if (field && typeof field === "object" && field.path) {
          query = query.populate(field);
        }
      });
    }

    // Execute query
    const record = await query;

    if (!record) {
      return {
        success: false,
        status: 404,
        error: "Record not found",
        details: `${modelName} with ID ${recordId} not found`,
        type: "not_found",
      };
    }

    // Prepare response data (exclude specified fields and transform image URLs)
    const responseData = { ...record.toObject({ flattenMaps: true }) };
    excludeFields.forEach((field) => {
      delete responseData[field];
    });

    if (shouldHydrateTxPolyRef) {
      await hydrateTransactionPolymorphicRef(responseData);
    }

    // Transform image URLs to full URLs
    const transformedData = transformImageUrls(responseData, Model, req);
    stripPasswordFieldsDeep(transformedData);

    console.log(`✅ Successfully fetched ${modelName} with ID: ${recordId}`);

    return {
      success: true,
      status: 200,
      data: transformedData,
    };
  } catch (error) {
    console.error("❌ Get by ID error:", error);

    // Handle custom error handlers first
    if (errorHandlers[error.code]) {
      return errorHandlers[error.code](error);
    }

    // Handle specific error types
    switch (error.name) {
      case "CastError":
        if (error.path === "_id") {
          return {
            success: false,
            status: 400,
            error: "Invalid ID format",
            details: "The provided ID is not in the correct format",
            type: "invalid_id",
          };
        }
        return {
          success: false,
          status: 400,
          error: "Invalid data type",
          details: `${error.path} should be ${error.kind}`,
          type: "cast",
        };

      case "MongoError":
      case "MongoServerError":
        return {
          success: false,
          status: 500,
          error: "Database error",
          details: error.message,
          type: "database",
        };

      case "TypeError":
        return {
          success: false,
          status: 400,
          error: "Type error",
          details: error.message,
          type: "type",
        };

      case "ReferenceError":
        return {
          success: false,
          status: 500,
          error: "Reference error",
          details: error.message,
          type: "reference",
        };

      default:
        // Handle unknown errors
        {
          const httpHandled = responseFromExplicitHttpError(error);
          if (httpHandled) return httpHandled;
        }
        if (error.code) {
          // Handle HTTP status codes
          const statusCode =
            error.code >= 400 && error.code < 600 ? error.code : 500;
          return {
            success: false,
            status: statusCode,
            error: error.message || "Unknown error",
            details: error.stack,
            type: "unknown",
            code: error.code,
          };
        }

        // Handle network/connection errors
        if (error.message && error.message.includes("ECONNREFUSED")) {
          return {
            success: false,
            status: 503,
            error: "Database connection failed",
            details: "Unable to connect to database",
            type: "connection",
          };
        }

        // Generic error handler — always expose the real message; append stack in development
        {
          const msg =
            (
              error &&
              typeof error.message === "string" &&
              error.message.trim().length > 0
            ) ?
              error.message.trim()
            : String(error);
          return {
            success: false,
            status: 500,
            error: msg,
            details:
              process.env.NODE_ENV === "development" && error.stack ?
                `${msg}\n${error.stack}`
              : msg,
            type: "internal",
            timestamp: new Date().toISOString(),
          };
        }
    }
  }
};

/**
 * Generic function to find one record based on custom parameters
 * @param {Object} req - Express request object
 * @param {string} controllerName - Name of the controller/model (optional, auto-detected if not provided)
 * @param {Object} options - Configuration options
 * @returns {Object} Response object with success status and data
 *
 * Usage examples:
 * - Find by email: handleGenericFindOne(req, "user", { searchCriteria: { email: req.body.email } })
 * - Find by slug: handleGenericFindOne(req, "blog", { searchCriteria: { slug: req.params.slug } })
 * - Find with custom criteria: handleGenericFindOne(req, "product", {
 *     searchCriteria: { category: "electronics", active: true },
 *     populate: ["category", "reviews"],
 *     excludeFields: ["internal_notes"]
 *   })
 */
const handleGenericFindOne = async (
  req,
  controllerName = null,
  options = {},
) => {
  // Auto-detect controller name if not provided or empty
  const modelName =
    controllerName && controllerName.trim() !== "" ?
      controllerName
    : getControllerName();

  if (!modelName) {
    return {
      success: false,
      status: 500,
      error: "Controller name is required",
      details: "Please provide the controller name as the second parameter",
      type: "configuration",
    };
  }

  const {
    searchCriteria = {}, // Object with search criteria (e.g., { email: "user@example.com" })
    excludeFields = [], // Fields to exclude from response
    includeFields = [], // Fields to include (if specified, only these will be returned)
    populate = [], // Fields to populate (array of field names or objects)
    sort = {}, // Sort criteria (e.g., { createdAt: -1 })
    errorHandlers = {}, // Custom error handlers
    beforeFind = null, // Function to execute before finding (async function(searchCriteria, req))
    afterFind = null, // Function to execute after finding (async function(record, req))
  } = options;

  // Validate search criteria
  if (!searchCriteria || Object.keys(searchCriteria).length === 0) {
    return {
      success: false,
      status: 400,
      error: "Search criteria required",
      details: "Please provide searchCriteria in options to find a record",
      type: "missing_criteria",
    };
  }

  try {
    // Dynamically get the model
    const Model = getModelFromController(modelName);

    const { mongoosePopulate: populateForMongoose, shouldHydrateTxPolyRef } =
      normalizeTransactionPopulateList(modelName, populate);

    // console.log(`🔍 Finding one ${modelName} with criteria:`, searchCriteria);

    // Execute beforeFind hook if provided
    let finalCriteria = { ...searchCriteria };
    if (beforeFind && typeof beforeFind === "function") {
      try {
        const beforeResult = await beforeFind(finalCriteria, req);
        if (beforeResult) {
          finalCriteria = beforeResult;
        }
      } catch (hookError) {
        console.warn("⚠️ beforeFind hook error:", hookError);
      }
    }

    // Build query
    let query = Model.findOne(finalCriteria);

    // Add field selection if specified
    if (includeFields && includeFields.length > 0) {
      const fieldSelection = includeFields.join(" ");
      query = query.select(fieldSelection);
    } else if (excludeFields && excludeFields.length > 0) {
      const fieldExclusion = excludeFields
        .map((field) => `-${field}`)
        .join(" ");
      query = query.select(fieldExclusion);
    }

    // Add population if specified
    if (populateForMongoose && populateForMongoose.length > 0) {
      populateForMongoose.forEach((field) => {
        if (typeof field === "string") {
          query = query.populate(field);
        } else if (typeof field === "object") {
          // Support for complex population like { path: 'author', select: 'name email' }
          query = query.populate(field);
        }
      });
    }

    // Add sorting if specified
    if (sort && Object.keys(sort).length > 0) {
      query = query.sort(sort);
    }

    // Execute query
    const record = await query;

    if (!record) {
      return {
        success: false,
        status: 404,
        error: "Record not found",
        details: `${modelName} with criteria ${JSON.stringify(
          finalCriteria,
        )} not found`,
        type: "not_found",
      };
    }

    // Execute afterFind hook if provided
    if (afterFind && typeof afterFind === "function") {
      try {
        await afterFind(record, req);
      } catch (hookError) {
        console.warn("⚠️ afterFind hook error:", hookError);
      }
    }

    // Prepare response data
    let responseData;
    if (record.toObject) {
      responseData = record.toObject({ flattenMaps: true });
    } else {
      responseData = { ...record };
    }

    // Additional field exclusion (in case select didn't work or for computed fields)
    if (!includeFields || includeFields.length === 0) {
      excludeFields.forEach((field) => {
        delete responseData[field];
      });
    }

    if (shouldHydrateTxPolyRef) {
      await hydrateTransactionPolymorphicRef(responseData);
    }

    // Transform image URLs to full URLs
    const transformedData = transformImageUrls(responseData, Model, req);
    stripPasswordFieldsDeep(transformedData);

    console.log(
      `✅ Successfully found ${modelName} with criteria:`,
      finalCriteria,
    );

    return {
      success: true,
      status: 200,
      data: transformedData,
    };
  } catch (error) {
    console.error("❌ Find one error:", error);

    // Handle custom error handlers first
    if (errorHandlers[error.code]) {
      return errorHandlers[error.code](error);
    }

    // Handle specific error types
    switch (error.name) {
      case "CastError":
        return {
          success: false,
          status: 400,
          error: "Invalid data format",
          details: `Invalid format for field: ${error.path}`,
          type: "invalid_format",
        };

      case "ValidationError":
        return buildValidationFailurePayload(
          Object.values(error.errors).map((err) => ({
            field: err.path,
            message: err.message,
          })),
        );

      default:
        return {
          success: false,
          status: 500,
          error: "Database error",
          details: error.message,
          type: "database",
        };
    }
  }
};

const handleGenericCreate = async (
  req,
  controllerName = null,
  options = {},
) => {
  const result = await handleGenericCreateCore(req, controllerName, options);
  if (result?.success) {
    await maybeInvalidateModelListCache(req, controllerName, result, options);
  }
  await maybeLogGenericCrudFailure(
    req,
    controllerName,
    "create",
    result,
    options,
  );
  return result;
};

const handleGenericUpdate = async (
  req,
  controllerName = null,
  options = {},
) => {
  const result = await handleGenericUpdateCore(req, controllerName, options);
  if (result?.success) {
    await maybeInvalidateModelListCache(req, controllerName, result, options);
  }
  await maybeLogGenericCrudFailure(
    req,
    controllerName,
    "update",
    result,
    options,
  );
  return result;
};

/**
 * Clear list cache (`get-all`, `get-all-active`) for the mutated model.
 * Uses `{companyId}:{module}:{action}:*` keys (e.g. purchase_return).
 */
async function maybeInvalidateModelListCache(
  req,
  controllerName,
  result,
  options = {},
) {
  if (options.skipCacheInvalidation) return;

  const modelName =
    controllerName && String(controllerName).trim() !== "" ?
      String(controllerName).trim()
    : getControllerName();
  if (!modelName) return;

  try {
    const {
      invalidateModuleListCaches,
      resolveCompanyIdForCacheInvalidation,
      isListCacheBypassed,
    } = require("./redisCache");

    if (isListCacheBypassed(modelName)) return;

    const companyId = resolveCompanyIdForCacheInvalidation(req, result?.data);
    if (!companyId) {
      console.warn(
        `[cache] skip invalidation for ${modelName}: no company_id on req or saved record`,
      );
      return;
    }

    const deleted = await invalidateModuleListCaches(companyId, modelName);
    if (deleted > 0) {
      // console.log(
      //   `[cache] cleared ${deleted} list key(s) for ${modelName} (company ${companyId})`,
      // );
    }
  } catch (err) {
    console.warn(
      `[cache] invalidation failed for ${modelName}:`,
      err?.message || err,
    );
  }
}

module.exports = {
  generateSlug,
  getControllerName,
  getModelFromController,
  coalesceObjectId,
  handleGenericCreate,
  handleGenericUpdate,
  handleGenericSoftDelete,
  handleGenericRestore,
  handleGenericDelete,
  handleGenericGetById,
  handleGenericGetAll,
  handleGenericFindOne,
  handleImageUpload,
  parseSearchFieldsFromQuery,
  mergeSearchIntoFilter,
  buildPopulateFromQuery,
  shouldTreatQueryKeyAsPopulateOnly,
  activeNotDeletedCriteria,
  parseObjectIdListFromQuery,
  applyIncludeExcludeIdQueryFilter,
  INCLUDE_EXCLUDE_ID_QUERY_KEYS,
};
