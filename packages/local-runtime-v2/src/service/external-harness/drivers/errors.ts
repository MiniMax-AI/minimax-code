export function classifyDriverFailure(text: string) {
  if (
    /\bunauthorized\b|\b401\b|authentication required|auth(?:entication)? failed|no api key|missing.*(?:credential|api[_ -]?key|token)|(?:api[_ -]?key|credential).*(?:missing|not set|not configured|required|empty)|not (?:logged|signed) in|please (?:use \/login|log in|sign in)|login required|run [`'"]?opencode auth|未登录|请先登录|认证失败/i.test(
      text,
    )
  )
    return 'cli_login';
  if (
    /account\b.*\b(?:deactivated|disabled|suspended)|invalid[ _-]?(?:api[ _-]?)?key|incorrect api key|\b403\b|\bforbidden\b|insufficient[_ -]?quota|quota exceeded|billing|credit balance|账号不可用|密钥无效|额度不足/i.test(
      text,
    )
  )
    return 'cli_account';
  if (
    /providermodelnotfound|modelnotfound|model\b.*\b(?:not found|does not exist|unavailable|unsupported)|unknown model|select a model|no model selected|未选择模型|请先选择模型|模型不存在/i.test(
      text,
    )
  )
    return 'cli_model';
  return undefined;
}
