// Public diagnostic messages. Do not interpolate the worker's stdout/stderr.
const messages = {
  COREMAIL_WAL:['检测到 Coremail 写入日志（WAL），无法确认目录已同步。等待同步完成，退出客户端后重试。','Coremail WAL present. Finish syncing, quit the client and retry.'],
  COREMAIL_JOURNAL:['检测到 Coremail 事务日志，目录可能正在写入。等待同步完成，退出客户端后重试。','Coremail journal present. Finish syncing, quit the client and retry.'],
  CATALOG_CHANGED:['扫描期间 Coremail 目录发生变化。等待邮件同步完成后重试。','Coremail catalog changed during the scan. Retry after syncing.'],
  MAIL_CHANGED:['建立索引期间 Coremail 目录发生变化。请在同步结束后重试。','Coremail catalog changed during indexing. Retry after syncing.'],
  STORAGE_CHANGED:['Coremail 邮件存储位置与添加时不一致。确认存储盘已连接，或重新识别邮件目录。','Coremail storage changed. Check the drive or rescan.'],
  FOLDER_GONE:['Coremail 中找不到原邮件文件夹。请重新识别并选择当前文件夹。','The original Coremail folder is missing. Rescan and select it again.'],
  METADATA_MISSING:['缺少 Coremail 目录数据库。检查账号是否已完整同步到本机。','Coremail metadata missing. Check account sync.'],
  METADATA_UNSAFE:['Coremail 目录数据库不是独立的普通文件。请选择原始数据目录。','Select the original Coremail data folder, not a link.'],
  CATALOG_SIZE:['Coremail 目录数据库超过 512 MiB。请改用分批导出的 EML 文件。','Coremail catalog exceeds 512 MiB. Import EML batches.'],
  MAIL_LIMIT:['邮件存储目录超过 30 万个文件。请分批导出 EML 后导入。','Mail storage exceeds 300,000 files. Import EML batches.'],
  CATALOG_INVALID:['Coremail 文件夹编号重复或数量超过 5000。请核对目录数据。','Duplicate Coremail folder IDs or more than 5,000 folders.'],
  CATALOG_EMPTY:['Coremail 的文件夹列表为空。同步账号后重新识别。','Coremail folder list is empty. Sync and rescan.'],
  READER_MISSING:['缺少 Coremail 本地读取器配置。请重新配置读取器。','Configure the Coremail reader.'],
  READER_CONFIG:['Coremail 读取器配置无效。请重新配置可信读取器。','Invalid Coremail reader configuration. Check the reader.'],
  READER_CHANGED:['Coremail 读取器文件已变更，校验未通过。请核实来源后重新配置。','Reader verification failed. Verify and reconfigure the local reader.'],
  ROOT:['来源目录不可用或不符合本地目录要求。检查目录是否移动、断开或变为链接。','Check for a moved, disconnected or linked source folder.'],
  TOO_MANY:['文档候选数量超过 2000。请分目录添加。','More than 2,000 files. Add smaller folders.'],
  MAIL_EMPTY:['没有成功解析的邮件。请确认邮件已下载到本机且格式受支持。','No messages parsed. Check local downloads and formats.'],
  WEB_EMPTY:['网页未提取到正文。请检查链接或登录状态。','No page text extracted. Check the link or sign-in.'],
  DB_BUSY:['数据库正被其他任务占用。等待写入结束后重试。','Database busy. Retry after other writes finish.'],
  DB_FORMAT:['数据库格式不受支持或文件损坏。请检查数据文件和读取器版本。','Unsupported or damaged database. Check files and reader version.'],
  DB_READ:['读写数据库失败。请检查数据库格式和文件权限。','Database operation failed. Check the schema and access.'],
  FILE_BUSY:['文件被其他程序占用。请关闭占用程序后重试。','File locked by another program. Close it and retry.'],
  ACCESS:['文件访问被拒绝。请检查来源的读取权限和本地索引目录的写入权限。','Check source read and index write permissions.'],
  MISSING:['所需文件或目录不存在。确认存储盘和原目录仍可访问。','Required file missing. Check the storage drive and folder.'],
  DISK_FULL:['磁盘空间不足。释放本地存储空间后重试。','Not enough disk space. Free some storage and retry.'],
  IO:['文件读写失败。请检查存储盘连接和目录权限。','File operation failed. Check the drive and permissions.'],
  DEPENDENCY:['缺少 Python 读取依赖。请检查知识库运行环境。','Missing Python module. Check the runtime.'],
  STALL:['读取进程连续 6 分钟没有返回进度，已停止。请检查存储盘或稍后重试。','No worker progress for 6 minutes. Check storage and retry.'],
  OUTPUT_LIMIT:['读取进程返回的数据超过容量限制。请缩小处理范围。','Worker response exceeds the limit. Reduce the scope.'],
  UNKNOWN:['索引处理异常，未能确定具体原因。请单独刷新该来源。','Unclassified indexing error. Retry this source separately.'],
}

export function buildFailure(code,refresh=false) {
  const key=Object.hasOwn(messages,code) ? code : 'UNKNOWN'
  const [cn,en]=messages[key]
  const error=new Error(cn+(refresh?' 原索引已保留。':'')+' / '+(refresh?'Previous index kept. ':'')+en)
  error.buildCode=key
  return error
}
