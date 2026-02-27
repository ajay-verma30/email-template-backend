// server.js — Figma→Email Smart Pipeline v3
// Run: node server.js
// Requires: npm install express cors multer

require("dotenv").config();

const express = require("express");
const cors    = require("cors");
const multer  = require("multer");
const path    = require("path");
const fs      = require("fs");

const app     = express();
const upload  = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// Accept up to 10 images named image_0, image_1, etc.
const multiUpload = upload.fields(
  Array.from({length:10},(_,i)=>({name:`image_${i}`,maxCount:1}))
);

app.use(cors());
app.use(express.json({ limit: "20mb" }));
app.use(express.static(path.join(__dirname, "public")));

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";

// ── Helper: call Anthropic ────────────────────────────────
async function callAnthropic(messages, max_tokens = 4096) {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ model: "claude-opus-4-5", max_tokens, messages }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || `Anthropic error ${response.status}`);
  return data;
}

// ── Route 1: Figma API proxy (with deep node extraction) ──
app.get("/api/figma/:fileKey", async (req, res) => {
  const { fileKey } = req.params;
  const { nodeId }  = req.query;
  const figmaToken  = req.headers["x-figma-token"];
  try {
    // Use nodes endpoint if nodeId given (lighter), else full file
    let url;
    if (nodeId) {
      url = `https://api.figma.com/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`;
    } else {
      url = `https://api.figma.com/v1/files/${fileKey}`;
    }
    const headers = figmaToken ? { "X-Figma-Token": figmaToken } : {};

    // Retry once on 429
    let response = await fetch(url, { headers });
    if (response.status === 429) {
      await new Promise(r => setTimeout(r, 2000)); // wait 2s
      response = await fetch(url, { headers });
    }
    const data = await response.json();
    if (!response.ok) return res.status(response.status).json({ error: data.message || `Figma API error ${response.status}` });

    // Normalise: /files/nodes wraps differently from /files
    const normalised = data.nodes
      ? { name: fileKey, document: { type: "DOCUMENT", children: Object.values(data.nodes).map(n => n.document).filter(Boolean) } }
      : data;
    const extracted = deepExtract(normalised);
    res.json({ extracted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Deep extraction — pulls ALL text content, colors, fonts, structure
function deepExtract(data) {
  const colors   = new Set();
  const fonts    = new Set();
  const texts    = [];
  const images   = [];
  const screens  = [];
  const buttons  = [];

  function walk(node, depth) {
    if (!node) return;

    // Colors
    if (node.fills) node.fills.forEach(f => {
      if (f.type === "SOLID" && f.color) {
        const { r, g, b } = f.color;
        colors.add("#" + [r,g,b].map(v => Math.round(v*255).toString(16).padStart(2,"0")).join(""));
      }
    });

    // Fonts + text content
    if (node.type === "TEXT" && node.characters) {
      fonts.add(node.style?.fontFamily || "");
      texts.push({
        content: node.characters,
        fontSize: node.style?.fontSize,
        fontWeight: node.style?.fontWeight,
        fontFamily: node.style?.fontFamily,
        isHeading: (node.style?.fontSize || 0) >= 24,
        isButton: node.name?.toLowerCase().includes("button") || node.name?.toLowerCase().includes("cta"),
      });
      if (node.name?.toLowerCase().includes("button") || node.name?.toLowerCase().includes("cta")) {
        buttons.push(node.characters);
      }
    }

    // Images
    if (node.type === "RECTANGLE" && node.fills?.some(f => f.type === "IMAGE")) {
      images.push({ name: node.name, id: node.id });
    }

    // Screens / frames
    if (depth <= 2 && ["FRAME","COMPONENT","SECTION"].includes(node.type) && node.name) {
      screens.push({ id: node.id, name: node.name, type: node.type,
        width: node.absoluteBoundingBox?.width,
        height: node.absoluteBoundingBox?.height });
    }

    if (node.children) node.children.forEach(c => walk(c, depth + 1));
  }

  walk(data.document, 0);

  return {
    fileName: data.name,
    colors:   [...colors].filter(Boolean).slice(0, 20),
    fonts:    [...fonts].filter(Boolean).slice(0, 10),
    texts:    texts.slice(0, 60),
    images:   images.slice(0, 20),
    screens:  screens.slice(0, 24),
    buttons:  buttons.slice(0, 10),
    headings: texts.filter(t => t.isHeading).map(t => t.content),
    bodyTexts: texts.filter(t => !t.isHeading && !t.isButton && (t.content?.length || 0) > 20).map(t => t.content),
  };
}

// ── Route 2: Generate from text extraction alone ──────────
app.post("/api/generate", async (req, res) => {
  try {
    const data = await callAnthropic(req.body.messages);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Route 3: Screenshot → HTML (vision approach) ──────────
app.post("/api/screenshot-to-html", multiUpload, async (req, res) => {
  try {
    const { format = "html", extraInstructions = "", extractedTokens = "{}" } = req.body;
    const tokens = JSON.parse(extractedTokens);
    const images = collectImages(req);
    const content = buildMultiImageContent(images, buildScreenshotPrompt(format, extraInstructions, tokens));
    const data = await callAnthropic([{ role: "user", content }], 8192);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Route 4: Smart combined — multi-images + deep tokens + text ──
app.post("/api/smart-generate", multiUpload, async (req, res) => {
  try {
    const { format = "html", extraInstructions = "", extractedData = "{}" } = req.body;
    const extracted = JSON.parse(extractedData);
    const images = collectImages(req);
    const prompt = buildSmartPrompt(format, extraInstructions, extracted, images);
    const content = buildMultiImageContent(images, prompt);
    const data = await callAnthropic([{ role: "user", content }], 8192);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Helpers: collect + build multi-image content ──────────
function collectImages(req) {
  const images = [];
  const count = parseInt(req.body.imageCount || "1");
  for (let i = 0; i < count; i++) {
    const fileArr = req.files?.[`image_${i}`];
    const label   = req.body[`label_${i}`] || `Image ${i + 1}`;
    if (fileArr && fileArr[0]) {
      images.push({
        index: i,
        label,
        base64: fileArr[0].buffer.toString("base64"),
        mimeType: fileArr[0].mimetype || "image/png",
      });
    }
  }
  return images;
}

function buildMultiImageContent(images, promptText) {
  const content = [];
  images.forEach((img, i) => {
    // Label each image clearly so Claude knows which is which
    content.push({ type: "text", text: `━━━ IMAGE ${i + 1}: "${img.label}" ━━━` });
    content.push({ type: "image", source: { type: "base64", media_type: img.mimeType, data: img.base64 } });
  });
  content.push({ type: "text", text: promptText });
  return content;
}

function buildScreenshotPrompt(format, extra, tokens) {
  const fmtGuide = {
    html: `Complete standalone HTML email. Tables-only layout. ALL inline CSS. Max 600px wide. Output HTML only, no explanation.`,
    mjml: `Complete MJML v4 file. Output MJML only, no explanation.`,
    tailwind: `Complete HTML with Tailwind CDN. Max-w-[600px]. Output HTML only, no explanation.`,
  };
  return `You are a world-class email HTML engineer. Carefully examine the Figma design screenshot provided.
Reproduce it as a pixel-accurate, production-ready email template.

COLORS DETECTED: ${tokens.colors?.join(", ") || "use colors from screenshot"}
FONTS DETECTED:  ${tokens.fonts?.join(", ") || "use fonts from screenshot"}
${extra ? "EXTRA: " + extra : ""}

RULES:
1. The screenshot IS your spec — reproduce every section top-to-bottom
2. Use EXACT background colors, text colors, button colors from the screenshot
3. Use the EXACT text visible in the screenshot — no placeholder text
4. Match font sizes, weights, letter-spacing, and alignment precisely
5. For photos/images: use <img src="https://via.placeholder.com/WxH/BGCOLOR/FGCOLOR" width="W"> matching dimensions
6. ${fmtGuide[format]}`;
}

function buildSmartPrompt(format, extra, extracted, images = []) {
  const colors = extracted.colors || [];
  const fonts  = extracted.fonts  || ["Arial"];
  const texts  = extracted.texts  || [];

  // Identify primary colors by position
  const primaryColor   = colors[0] || "#3aecb9";
  const bgDark         = colors.find(c => c === "#2d2d2f" || c === "#1a1a1a" || c === "#333") || colors[1] || "#2d2d2f";
  const allTextContent = texts.map(t => `"${t.content}" [${t.isHeading ? "HEADING " + t.fontSize + "px" : t.isButton ? "BUTTON" : "body " + (t.fontSize||14) + "px"}]`).join("\n");

  const fmtGuide = {
    html: `OUTPUT: Complete standalone HTML email file ONLY. No explanation, no markdown.
LAYOUT RULES (STRICT):
- Outer wrapper: <table width="100%" bgcolor="#f5f5f5"><tr><td align="center">
- Email container: <table width="600" style="max-width:600px">
- Every section is a <tr><td> row inside the container table
- ALL CSS must be inline style="" attributes — NO <style> blocks except one for media queries
- NO divs for layout — tables only (Outlook compatibility)
- Images: use placeholder <img src="https://via.placeholder.com/600x400" width="600"> unless real URL known`,
    mjml: `OUTPUT: Complete MJML v4 file ONLY. No explanation.
Use mj-section for each visual row, mj-column inside, mj-text/mj-image/mj-button for content.`,
    tailwind: `OUTPUT: Complete HTML file with Tailwind CDN only. No explanation.
Use max-w-[600px] mx-auto. Each section in its own div block.`,
  };

  return `You are a world-class email HTML engineer. You are given a SCREENSHOT of a Figma email design.
Your task: reproduce it as a PIXEL-PERFECT email template.

━━━ CRITICAL RULES ━━━
1. LOOK AT THE SCREENSHOT FIRST — it is your source of truth for layout, colors, spacing
2. Reproduce EVERY section you see, in the EXACT same order top-to-bottom
3. Use the EXACT colors from the screenshot — do NOT guess or use defaults
4. Use the EXACT text you can read in the screenshot
5. Match font sizes, weights, alignment, and spacing visually
6. For images you cannot reproduce, use a placeholder with the correct dimensions and background color

━━━ EXTRACTED DATA (use to confirm what you see) ━━━
Colors from Figma: ${colors.join(", ")}
Fonts from Figma:  ${fonts.join(", ")}
All text nodes:
${allTextContent || "(none extracted — rely on screenshot)"}

━━━ IMAGES PROVIDED ━━━
${images.length > 0 ? images.map((img,i) => `Image ${i+1} "${img.label}": use this for its corresponding section in the email`).join("\n") : "No images provided"}

━━━ SECTION-BY-SECTION APPROACH ━━━
${images.length > 1
  ? `You have ${images.length} images. Each corresponds to a section of the email:
${images.map((img,i) => `- Image ${i+1} "${img.label}" → reproduce as email section ${i+1}`).join("\n")}
Combine them all into ONE complete email template, top to bottom.`
  : `Scan the screenshot from TOP to BOTTOM. Reproduce every section as a table row.`
}

━━━ FORMAT ━━━
${fmtGuide[format]}

${extra ? "━━━ EXTRA REQUIREMENTS ━━━\n" + extra : ""}`;
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n✅ Smart Figma→Email pipeline running at http://localhost:${PORT}`);
  console.log(`   Endpoints: /api/figma, /api/generate, /api/screenshot-to-html, /api/smart-generate\n`);
});