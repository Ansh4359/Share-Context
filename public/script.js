const urlInput = document.getElementById('chatUrl');
const serviceTag = document.getElementById('serviceTag');
const convertBtn = document.getElementById('convertBtn');
const status = document.getElementById('status');

const SERVICES = {
  'chatgpt': { name: 'ChatGPT', pattern: /(chatgpt\.com|chat\.openai\.com)/i },
  'claude': { name: 'Claude', pattern: /claude\.ai/i },
  'gemini': { name: 'Gemini', pattern: /gemini\.google\.com|g\.co\/gemini/i },
  'perplexity': { name: 'Perplexity', pattern: /perplexity\.ai/i },
  'grok': { name: 'Grok', pattern: /grok\.com|x\.com\/i\/grok/i }
};

function detectService(url) {
  for (const [key, service] of Object.entries(SERVICES)) {
    if (service.pattern.test(url)) {
      return { key, ...service };
    }
  }
  return null;
}

function updateServiceTag(service) {
  serviceTag.className = 'service-tag';
  if (service) {
    serviceTag.classList.add('detected', service.key);
    serviceTag.querySelector('.text').textContent = service.name;
  } else {
    serviceTag.querySelector('.text').textContent = 'Paste a link to detect';
  }
}

function showStatus(message, type) {
  status.textContent = message;
  status.className = `status show ${type}`;
}

function hideStatus() {
  status.className = 'status';
}

function downloadFile(content, filename) {
  const blob = new Blob([content], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function convert() {
  const url = urlInput.value.trim();
  
  if (!url) {
    showStatus('Please enter a chat share link', 'error');
    return;
  }
  
  hideStatus();
  convertBtn.disabled = true;
  convertBtn.classList.add('loading');
  
  try {
    const response = await fetch('/convert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    });
    
    const data = await response.json();
    
    if (data.success) {
      downloadFile(data.content, data.filename);
      showStatus('Download started!', 'success');
    } else {
      showStatus(data.error || 'Failed to convert', 'error');
    }
  } catch (error) {
    showStatus('Connection error. Is the server running?', 'error');
  } finally {
    convertBtn.disabled = false;
    convertBtn.classList.remove('loading');
  }
}

urlInput.addEventListener('input', (e) => {
  const service = detectService(e.target.value);
  updateServiceTag(service);
});

urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    convert();
  }
});

convertBtn.addEventListener('click', convert);
