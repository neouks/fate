import {X509Certificate} from 'node:crypto';
import {isIP} from 'node:net';
import {getCACertificates} from 'node:tls';

export interface ProfileTLS {
  system?: boolean;
  serverName?: string;
  ca?: string;
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), {statusCode:400, code:'INVALID_MODEL_TLS'});
}

// Only public certificates are accepted. Never spread arbitrary request options into TLS.
export function profileTLS(input: unknown, baseURL: string): ProfileTLS {
  if (input == null) return {};
  if (typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !['system','serverName','ca'].includes(k))) invalid('模型 TLS 设置无效');
  const {system=false,serverName='',ca=''} = input as ProfileTLS;
  if (typeof system !== 'boolean' || typeof serverName !== 'string' || typeof ca !== 'string') invalid('模型 TLS 设置格式错误');
  const name = serverName.trim().toLowerCase();
  const pem = ca.trim().replaceAll('\r\n','\n');
  if (!system && !name && !pem) return {};
  let url: URL;
  try { url = new URL(baseURL); } catch { invalid('请填写有效的 HTTPS 模型地址'); }
  if (url.protocol !== 'https:') invalid('模型 TLS 设置仅适用于 HTTPS 地址');
  if (name) {
    if (!isIP(url.hostname.replace(/^\[|\]$/g,''))) invalid('只有使用 IP 连接时才需要填写证书域名');
    if (name.length > 253 || isIP(name) || !/[a-z]/.test(name) ||
        name.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
      invalid('证书域名应为具体主机名，不能带通配符、协议、端口或路径');
    }
  }
  let certificates: string[] = [];
  if (pem) {
    if (pem.length > 65536) invalid('模型证书不能超过 64 KiB');
    const blocks = pem.match(/-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\s]+?-----END CERTIFICATE-----/g);
    if (!blocks || blocks.join('').replace(/\s/g,'') !== pem.replace(/\s/g,'')) invalid('只接受 PEM 格式公钥证书，请勿填写私钥');
    try { certificates = blocks.map(block => new X509Certificate(block).toString().trim()); }
    catch { invalid('无法解析 PEM 证书，请检查证书是否完整'); }
  }
  return {...(system && {system}), ...(name && {serverName:name}), ...(pem && {ca:certificates.join('\n')})};
}

export const tlsKey = (tls?:ProfileTLS) => JSON.stringify([!!tls?.system,tls?.serverName??'',tls?.ca??'']);

export function tlsOptions(tls:ProfileTLS) {
  // Supplying ca replaces Node's roots, so keep its defaults and NODE_EXTRA_CA_CERTS.
  const system = tls.system ? [...new Set([...getCACertificates('default'), ...getCACertificates('system')])] : undefined;
  const ca = tls.ca ? [...(system ?? getCACertificates('default')), tls.ca] : system;
  const requestTls = {rejectUnauthorized:true, ...(ca && {ca}), ...(tls.serverName && {servername:tls.serverName})};
  // A private model CA must never grant trust to the proxy itself.
  return {requestTls, proxyTls:{rejectUnauthorized:true, ...(system && {ca:system})}};
}

export function tlsDiagnostic(error:unknown):string | undefined {
  if (typeof error === 'string') error = new Error(error);
  for (let depth=0; depth<6 && error && typeof error==='object'; depth++) {
    const {code,message,cause} = error as NodeJS.ErrnoException;
    const text = [code,message].join(' ');
    if (/ERR_TLS_CERT_ALTNAME_INVALID|does not match certificate[’']s altnames/i.test(text))
      return 'HTTPS 证书与地址不匹配。请使用证书覆盖的域名，或在使用 IP 时填写服务商确认的证书域名。若使用 HTTPS 代理，也请核对代理域名。';
    if (/DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|self[- ]signed certificate|UNABLE_TO_(?:GET_ISSUER_CERT(?:_LOCALLY)?|VERIFY_LEAF_SIGNATURE)|unable to (?:get (?:local )?issuer certificate|verify the first certificate)/i.test(text))
      return 'HTTPS 证书不受信任。请检查服务端证书链。在「HTTPS 证书」中启用服务端系统证书，或添加已核实的模型 CA 或自签名证书。';
    if (/CERT_HAS_EXPIRED|certificate has expired|CERT_NOT_YET_VALID|certificate is not yet valid/i.test(text))
      return 'HTTPS 证书已过期或尚未生效，请检查服务端时间和证书有效期。';
    error = cause;
  }
}
