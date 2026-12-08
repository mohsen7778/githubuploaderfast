export async function onRequest(context) {
  const { request, env } = context;

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: cors });
  }

  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...cors, 'Content-Type': 'application/json' },
    });

  // ── AUTH ──────────────────────────────────────────────────────────────────
  const pw = request.headers.get('Authorization')?.replace('Bearer ', '');
  if (!pw || pw !== env.PASSWORD) {
    return json({ error: 'Unauthorized' }, 401);
  }

  try {
    const body = await request.json();
    const { action, repo, path, content, message, sha } = body;

    if (action === 'auth') return json({ ok: true });

    const cleanPath = (p) => String(p || '').replace(/^\/+/, '');
    const encodePath = (p) => cleanPath(p).split('/').map(encodeURIComponent).join('/');

    // ── CLOUDFLARE WORKERS ───────────────────────────────────────────────────
    if (action === 'cf') {
      const { cfPath, cfOpts = {} } = body;
      if (!cfPath) return json({ error: 'No cfPath' }, 400);
      if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) {
        return json({ error: 'CF_ACCOUNT_ID and CF_API_TOKEN secrets not set' }, 500);
      }
      const cfBase = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}`;

      if (cfOpts.method === undefined || cfOpts.method === 'GET') {
        const isList = cfPath === '/workers/scripts';
        const res = await fetch(cfBase + cfPath, {
          headers: {
            'Authorization': `Bearer ${env.CF_API_TOKEN}`,
            'Content-Type': 'application/json',
          }
        });
        if (isList) {
          const data = await res.json();
          if (!res.ok) return json({ error: data.errors?.[0]?.message || 'CF error' }, res.status);
          return json(data);
        } else {
          const script = await res.text();
          if (!res.ok) {
            let msg = 'Failed to fetch worker script';
            try { msg = JSON.parse(script).errors?.[0]?.message || msg; } catch (_) {}
            return json({ error: msg }, res.status);
          }
          return json({ script });
        }
      }

      if (cfOpts.method === 'PUT') {
        const script = cfOpts.script || '';
        const isModule = /(?:^|\s|;)export(?:\s+|\{)|(?:^|\s|;)import\s+/.test(script);

        if (isModule) {
          const today = new Date().toISOString().slice(0, 10);
          const metadata = {
            main_module: 'index.js',
            compatibility_date: today,
          };

          const form = new FormData();
          form.append(
            'metadata',
            new Blob([JSON.stringify(metadata)], { type: 'application/json' })
          );
          form.append(
            'index.js',
            new Blob([script], { type: 'application/javascript+module' }),
            'index.js'
          );

          const res = await fetch(cfBase + cfPath, {
            method: 'PUT',
            headers: {
              'Authorization': `Bearer ${env.CF_API_TOKEN}`,
            },
            body: form,
          });

          const text = await res.text();
          if (!res.ok) {
            let msg = 'CF deploy failed';
            try { msg = JSON.parse(text).errors?.[0]?.message || msg; } catch (_) {}
            return json({ error: msg }, res.status);
          }
          return json({ ok: true });
        } else {
          const res = await fetch(cfBase + cfPath, {
            method: 'PUT',
            headers: {
              'Authorization': `Bearer ${env.CF_API_TOKEN}`,
              'Content-Type': 'application/javascript',
            },
            body: script,
          });

          const text = await res.text();
          if (!res.ok) {
            let msg = 'CF deploy failed';
            try { msg = JSON.parse(text).errors?.[0]?.message || msg; } catch (_) {}
            return json({ error: msg }, res.status);
          }
          return json({ ok: true });
        }
      }

      return json({ error: 'Unsupported cfOpts.method' }, 400);
    }

    if (!repo) {
      return json({ error: 'No repo specified' }, 400);
    }
    const repoParts = String(repo).trim().split('/');
    if (repoParts.length !== 2 || !repoParts[0] || !repoParts[1]) {
      return json({ error: 'Invalid repo format (expected owner/repo)' }, 400);
    }
    const [owner, repoName] = repoParts;
    const encodedOwner = encodeURIComponent(owner);
    const encodedRepo = encodeURIComponent(repoName);

    // ═══════════════════════════════════════════════════════════════════════════
    // ── HUGGING FACE ──────────────────────────────────────────────────────────
    // ═══════════════════════════════════════════════════════════════════════════
    if (action && action.startsWith('hf_')) {
      const hfToken = env.HF_TOKEN;
      if (!hfToken) {
        return json({ error: 'HF_TOKEN secret not set' }, 500);
      }

      const encodedRepoId = `${encodedOwner}/${encodedRepo}`;

      // Detect repo type (models, datasets, spaces)
      async function getRepoType() {
        for (const type of ['models', 'datasets', 'spaces']) {
          const res = await fetch(`https://huggingface.co/api/${type}/${encodedRepoId}`, {
            headers: {
              'Authorization': `Bearer ${hfToken}`,
              'Accept': 'application/json'
            }
          });
          if (res.ok) return type;
        }
        return null;
      }

      const repoType = await getRepoType();
      if (!repoType) {
        return json({
          error: 'HF repo not found or not accessible. Check HF_TOKEN and repo name. If using a Fine-grained token, try a Classic Write token instead.'
        }, 404);
      }

      const resolvePrefix = repoType === 'models'
        ? `https://huggingface.co/${encodedRepoId}`
        : `https://huggingface.co/${repoType}/${encodedRepoId}`;

      const apiPrefix = `https://huggingface.co/api/${repoType}/${encodedRepoId}`;

      // ── HF TREE ─────────────────────────────────────────────────────────────
      if (action === 'hf_tree') {
        const subPath = cleanPath(path);

        async function fetchTree(treePath) {
          const suffix = treePath ? '/' + encodePath(treePath) : '';
          const url = `${apiPrefix}/tree/main${suffix}`;
          const res = await fetch(url, {
            headers: {
              'Authorization': `Bearer ${hfToken}`,
              'Accept': 'application/json'
            }
          });
          if (!res.ok) return [];
          const data = await res.json();
          return Array.isArray(data) ? data : [];
        }

        const flat = [];
        const queue = [subPath];
        const seen = new Set();

        while (queue.length) {
          const dir = queue.shift();
          if (seen.has(dir)) continue;
          seen.add(dir);

          const items = await fetchTree(dir);
          for (const item of items) {
            if (flat.some(f => f.path === item.path)) continue;
            flat.push({
              path: item.path,
              type: item.type === 'directory' ? 'tree' : 'blob'
            });
            if (item.type === 'directory') {
              queue.push(item.path);
            }
          }
        }

        return json({ tree: flat, truncated: false });
      }

      // ── HF GET ─────────────────────────────────────────────────────────────
      if (action === 'hf_get') {
        if (!path) return json({ error: 'No path specified' }, 400);

        const filePath = cleanPath(path);
        const url = `${resolvePrefix}/resolve/main/${encodePath(filePath)}`;

        const res = await fetch(url, {
          headers: { 'Authorization': `Bearer ${hfToken}` }
        });

        if (!res.ok) {
          const status = res.status;
          const errText = await res.text().catch(() => '');
          if (status === 401 || status === 403) {
            return json({ error: 'HF access denied. Token may lack permissions or repo is private.' }, status);
          }
          if (status === 404) {
            return json({ error: 'File not found on HF (check path and branch). Path: ' + filePath }, 404);
          }
          return json({ error: 'HF fetch failed: ' + errText }, status);
        }

        const arrayBuffer = await res.arrayBuffer();
        const base64 = encodeBytesBase64(new Uint8Array(arrayBuffer));

        return json({ content: base64, sha: 'hf-' + filePath });
      }

      // ── HF UPLOAD / APPEND ─────────────────────────────────────────────────
      if (action === 'hf_upload' || action === 'hf_append') {
        if (!path) return json({ error: 'No path specified' }, 400);
        if (typeof content !== 'string') return json({ error: 'No content specified' }, 400);

        const filePath = cleanPath(path);
        let finalContent = content;

        if (action === 'hf_append') {
          try {
            const getRes = await fetch(`${resolvePrefix}/resolve/main/${encodePath(filePath)}`, {
              headers: { 'Authorization': `Bearer ${hfToken}` }
            });
            if (getRes.ok) {
              const existing = await getRes.text();
              finalContent = existing + '\n\n' + content;
            }
          } catch (_) {
            // File might not exist, proceed with new content
          }
        }

        // Official HF commit endpoint uses NDJSON (application/x-ndjson)
        const commitUrl = `${apiPrefix}/commit/main`;
        const ndjsonBody = [
          JSON.stringify({
            key: 'header',
            value: {
              summary: message || `${action}: ${filePath}`,
              description: ''
            }
          }),
          JSON.stringify({
            key: 'file',
            value: {
              content: encodeBase64(finalContent),
              path: filePath,
              encoding: 'base64'
            }
          })
        ].join('\n');

        const commitRes = await fetch(commitUrl, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${hfToken}`,
            'Content-Type': 'application/x-ndjson',
          },
          body: ndjsonBody,
        });

        if (!commitRes.ok) {
          const errText = await commitRes.text();
          let errMsg = 'HF commit failed';
          try {
            const errJson = JSON.parse(errText);
            errMsg = errJson.error || errJson.message || errMsg;
          } catch (_) {
            if (errText) errMsg = errText;
          }
          return json({ error: errMsg }, commitRes.status);
        }

        return json({ ok: true });
      }

      return json({ error: 'Unknown HF action' }, 400);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // ── GITHUB ────────────────────────────────────────────────────────────────
    // ═══════════════════════════════════════════════════════════════════════════
    if (!env.GITHUB_TOKEN) {
      return json({ error: 'GITHUB_TOKEN secret not set' }, 500);
    }

    const gh = (url, opts = {}) =>
      fetch(`https://api.github.com${url}`, {
        ...opts,
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          'Content-Type': 'application/json',
          'User-Agent': 'octave-deployer',
          Accept: 'application/vnd.github.v3+json',
          ...(opts.headers || {}),
        },
      });

    // Files over 1MB come back from the contents API with empty content; load them via the blob API (up to 100MB)
    const fillLargeContent = async (data) => {
      if (!data || Array.isArray(data) || !data.sha) return;
      if (data.size === 0 || (data.content && data.encoding === 'base64')) return;
      const blobRes = await gh(`/repos/${encodedOwner}/${encodedRepo}/git/blobs/${data.sha}`);
      if (!blobRes.ok) return;
      const blob = await blobRes.json();
      if (blob.content) {
        data.content = blob.content;
        data.encoding = blob.encoding || 'base64';
      }
    };

    // ── GITHUB TREE ─────────────────────────────────────────────────────────
    if (action === 'tree') {
      if (path) {
        const res = await gh(`/repos/${encodedOwner}/${encodedRepo}/contents/${encodePath(path)}`);
        const data = await res.json();
        if (!res.ok) return json({ error: data.message || 'Failed to list folder' }, res.status);
        const entries = Array.isArray(data) ? data.map(e => ({ name: e.name, path: e.path, type: e.type })) : [];
        return json({ entries });
      }
      let res = await gh(`/repos/${encodedOwner}/${encodedRepo}/git/trees/main?recursive=1`);
      if (!res.ok) res = await gh(`/repos/${encodedOwner}/${encodedRepo}/git/trees/master?recursive=1`);
      if (!res.ok) {
        const repoRes = await gh(`/repos/${encodedOwner}/${encodedRepo}`);
        if (repoRes.ok) {
          const repoData = await repoRes.json();
          if (repoData.default_branch && repoData.default_branch !== 'main' && repoData.default_branch !== 'master') {
            res = await gh(`/repos/${encodedOwner}/${encodedRepo}/git/trees/${encodeURIComponent(repoData.default_branch)}?recursive=1`);
          }
        }
      }
      const data = await res.json();
      if (!res.ok) return json({ error: data.message || 'Failed to load repository tree' }, res.status);
      return json(data);
    }

    // ── GITHUB GET ──────────────────────────────────────────────────────────
    if (action === 'get') {
      if (!path) return json({ error: 'No path specified' }, 400);
      const res = await gh(`/repos/${encodedOwner}/${encodedRepo}/contents/${encodePath(path)}`);
      const data = await res.json();
      if (res.ok) await fillLargeContent(data);
      if (!res.ok) return json({ error: (data && data.message) || 'GitHub error', github_status: res.status }, res.status);
      return json(data);
    }

    // ── GITHUB UPLOAD / APPEND ──────────────────────────────────────────────
    if (action === 'upload' || action === 'append') {
      if (!path) return json({ error: 'No path specified' }, 400);
      if (typeof content !== 'string') return json({ error: 'No content specified' }, 400);

      const targetPath = cleanPath(path);
      const encodedTarget = encodePath(targetPath);
      let fileSha = sha || null;
      let finalContent = content;

      const getRes = await gh(`/repos/${encodedOwner}/${encodedRepo}/contents/${encodedTarget}`);
      if (getRes.ok) {
        const existing = await getRes.json();
        fileSha = existing.sha;
        if (action === 'append') {
          await fillLargeContent(existing);
          const existingText = existing.content ? decodeBase64(existing.content) : '';
          finalContent = existingText ? (existingText + '\n\n' + content) : content;
        }
      }

      const encoded = encodeBase64(finalContent);

      const putRes = await gh(`/repos/${encodedOwner}/${encodedRepo}/contents/${encodedTarget}`, {
        method: 'PUT',
        body: JSON.stringify({
          message: message || `${action}: ${targetPath}`,
          content: encoded,
          ...(fileSha ? { sha: fileSha } : {}),
        }),
      });

      let putData = {};
      try { putData = await putRes.json(); } catch (_) {}

      if (!putRes.ok) {
        const ghMsg = putData.message || 'GitHub PUT failed';
        const isWorkflow = /^\.github\/workflows\//i.test(targetPath);

        if (isWorkflow && (putRes.status === 404 || putRes.status === 403 || putRes.status === 422)) {
          return json({
            error: `Cannot update workflow "${targetPath}" (GitHub ${putRes.status}: ${ghMsg}). Update GITHUB_TOKEN to include "workflow" scope (Classic PAT) or "Workflows: Read and write" + "Contents: Read and write" (Fine-grained PAT).`,
            github_status: putRes.status,
          }, putRes.status);
        }

        if (putRes.status === 404) {
          return json({
            error: `GitHub 404 Not Found saving "${targetPath}". Check that "${owner}/${repoName}" exists and GITHUB_TOKEN has write access ("repo" scope or "Contents: Read and write").`,
            github_status: 404,
          }, 404);
        }

        return json({
          error: `${ghMsg} (HTTP ${putRes.status})`,
          github_status: putRes.status,
        }, putRes.status);
      }

      return json(putData);
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: e.message || 'Server error' }, 500);
  }
}

// Chunked UTF-8 safe base64 encode
function encodeBytesBase64(bytes) {
  let binary = '';
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function encodeBase64(str) {
  return encodeBytesBase64(new TextEncoder().encode(str));
}

// UTF-8 safe base64 decode
function decodeBase64(b64) {
  const binary = atob(String(b64 || '').replace(/\s/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
