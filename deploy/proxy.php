<?php
// cPanel fallback proxy: Apache -> PHP -> Node on 127.0.0.1:8000
// Used when RewriteRule [P] is blocked and returns 403.

function posProxySendCorsHeaders() {
    $origin = isset($_SERVER['HTTP_ORIGIN']) ? trim((string) $_SERVER['HTTP_ORIGIN']) : '';
    if ($origin === '') {
        return;
    }
    header('Access-Control-Allow-Origin: ' . $origin);
    header('Access-Control-Allow-Credentials: true');
    header('Vary: Origin');
}

function posProxyFlattenFields($data, $prefix, &$out) {
    if (!is_array($data)) {
        $out[$prefix] = $data;
        return;
    }
    foreach ($data as $key => $value) {
        $next = $prefix === '' ? (string) $key : $prefix . '[' . $key . ']';
        posProxyFlattenFields($value, $next, $out);
    }
}

function posProxyCollectFiles($files, $prefix, &$out) {
    if (!is_array($files) || !isset($files['tmp_name'])) {
        if (!is_array($files)) {
            return;
        }
        foreach ($files as $key => $value) {
            $next = $prefix === '' ? (string) $key : $prefix . '[' . $key . ']';
            posProxyCollectFiles($value, $next, $out);
        }
        return;
    }

    if (is_array($files['tmp_name'])) {
        foreach ($files['tmp_name'] as $key => $tmpName) {
            $next = $prefix . '[' . $key . ']';
            posProxyCollectFiles(array(
                'name' => isset($files['name'][$key]) ? $files['name'][$key] : '',
                'type' => isset($files['type'][$key]) ? $files['type'][$key] : 'application/octet-stream',
                'tmp_name' => $tmpName,
                'error' => isset($files['error'][$key]) ? $files['error'][$key] : UPLOAD_ERR_NO_FILE,
                'size' => isset($files['size'][$key]) ? $files['size'][$key] : 0,
            ), $next, $out);
        }
        return;
    }

    if ((int) $files['error'] !== UPLOAD_ERR_OK || !is_uploaded_file($files['tmp_name'])) {
        return;
    }
    $out[] = array(
        'field' => $prefix,
        'name' => (string) $files['name'],
        'type' => $files['type'] !== '' ? (string) $files['type'] : 'application/octet-stream',
        'tmp_name' => (string) $files['tmp_name'],
    );
}

function posProxyBuildMultipartBody(&$contentType) {
    $boundary = '----PosProxy' . bin2hex(random_bytes(12));
    $contentType = 'multipart/form-data; boundary=' . $boundary;
    $eol = "\r\n";
    $body = '';

    $fields = array();
    posProxyFlattenFields($_POST, '', $fields);
    foreach ($fields as $name => $value) {
        if ($name === '') {
            continue;
        }
        $body .= '--' . $boundary . $eol;
        $body .= 'Content-Disposition: form-data; name="' . str_replace('"', '\\"', $name) . '"' . $eol . $eol;
        $body .= (string) $value . $eol;
    }

    $files = array();
    posProxyCollectFiles($_FILES, '', $files);
    foreach ($files as $file) {
        $contents = file_get_contents($file['tmp_name']);
        if ($contents === false) {
            continue;
        }
        $body .= '--' . $boundary . $eol;
        $body .= 'Content-Disposition: form-data; name="' . str_replace('"', '\\"', $file['field']) . '"; filename="' . str_replace('"', '\\"', $file['name']) . '"' . $eol;
        $body .= 'Content-Type: ' . $file['type'] . $eol . $eol;
        $body .= $contents . $eol;
    }

    $body .= '--' . $boundary . '--' . $eol;
    return $body;
}

function posProxyReadRequestBody(&$contentType) {
    $raw = file_get_contents('php://input');
    if ($raw !== false && $raw !== '') {
        return $raw;
    }

    $type = strtolower((string) $contentType);
    if (strpos($type, 'multipart/form-data') !== false) {
        return posProxyBuildMultipartBody($contentType);
    }
    if (strpos($type, 'application/x-www-form-urlencoded') !== false && !empty($_POST)) {
        return http_build_query($_POST);
    }
    return $raw === false ? '' : $raw;
}

$node = 'http://127.0.0.1:8000';
$uri = isset($_SERVER['REQUEST_URI']) ? $_SERVER['REQUEST_URI'] : '/';
$url = $node . $uri;

$method = isset($_SERVER['REQUEST_METHOD']) ? $_SERVER['REQUEST_METHOD'] : 'GET';
$headers = array();
$forwardedAuthorization = false;

foreach ($_SERVER as $key => $value) {
    if (strpos($key, 'HTTP_') !== 0) {
        continue;
    }
    $name = str_replace(' ', '-', ucwords(strtolower(str_replace('_', ' ', substr($key, 5)))));
    if (strtolower($name) === 'host') {
        continue;
    }
    if (strtolower($name) === 'authorization') {
        $forwardedAuthorization = true;
    }
    $headers[] = $name . ': ' . $value;
}

// Apache/PHP often hides Authorization from HTTP_* unless .htaccess copies it.
if (!$forwardedAuthorization) {
    $authorization = '';
    if (!empty($_SERVER['REDIRECT_HTTP_AUTHORIZATION'])) {
        $authorization = $_SERVER['REDIRECT_HTTP_AUTHORIZATION'];
    } elseif (function_exists('getallheaders')) {
        $requestHeaders = getallheaders();
        if (is_array($requestHeaders)) {
            foreach ($requestHeaders as $headerName => $headerValue) {
                if (strtolower((string) $headerName) === 'authorization') {
                    $authorization = $headerValue;
                    break;
                }
            }
        }
    }
    $authorization = trim((string) $authorization);
    if ($authorization !== '') {
        $headers[] = 'Authorization: ' . $authorization;
    }
}

$contentType = !empty($_SERVER['CONTENT_TYPE']) ? (string) $_SERVER['CONTENT_TYPE'] : '';
$body = posProxyReadRequestBody($contentType);

if ($contentType !== '') {
    $headers[] = 'Content-Type: ' . $contentType;
}
// Let curl set Content-Length from the body we actually forward. PHP leaves
// multipart php://input empty, so the original length would stall Node.

$headers[] = 'X-Forwarded-For: ' . (isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : '');
$https = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off');
$headers[] = 'X-Forwarded-Proto: ' . ($https ? 'https' : 'http');
$headers[] = 'X-Forwarded-Host: ' . (isset($_SERVER['HTTP_HOST']) ? $_SERVER['HTTP_HOST'] : '');

$ch = curl_init($url);
curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $method);
curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_HEADER, true);
curl_setopt($ch, CURLOPT_FOLLOWLOCATION, false);
curl_setopt($ch, CURLOPT_TIMEOUT, 300);
curl_setopt($ch, CURLOPT_CONNECTTIMEOUT, 10);

if ($body !== '') {
    curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
}

$response = curl_exec($ch);
if ($response === false) {
    http_response_code(502);
    posProxySendCorsHeaders();
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(array(
        'ok' => false,
        'error' => 'Node proxy failed',
        'detail' => curl_error($ch),
    ));
    curl_close($ch);
    exit;
}

$headerSize = curl_getinfo($ch, CURLINFO_HEADER_SIZE);
$status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);

$rawHeaders = substr($response, 0, $headerSize);
$respBody = substr($response, $headerSize);

http_response_code($status);
foreach (explode("\r\n", $rawHeaders) as $line) {
    if ($line === '' || stripos($line, 'HTTP/') === 0) {
        continue;
    }
    if (stripos($line, 'Transfer-Encoding:') === 0) {
        continue;
    }
    if (stripos($line, 'Connection:') === 0) {
        continue;
    }
    header($line, false);
}

echo $respBody;
