import https from 'node:https'

export default function getIsgd(url: string, text?: string): Promise<string> {
  const getStr
    = `https://is.gd/create.php?format=simple&url=${encodeURIComponent(url)}${
      text ? `&shorturl=${encodeURIComponent(text)}` : ''}`
  return new Promise((resolve, reject) => {
    const req = https.get(getStr, (res) => {
      let body = ''
      res.on('data', chunk => (body += chunk))
      res.on('end', () => {
        const status = res.statusCode ?? 0
        if (status < 200 || status >= 300)
          reject(new Error(`is.gd HTTP ${status}: ${body}`))
        else
          resolve(body)
      })
      res.on('error', reject)
    })
    req.on('error', reject)
  })
}

/*

    lookup: function(url, cb) {
        https.get('https://is.gd/forward.php?format=simple&shorturl=' + encodeURIComponent(url), function (res) {
            var body = '';
            res.on('data', function(chunk) { body += chunk; });
            res.on('end', function() { cb(body); });
        });
    }

*/
