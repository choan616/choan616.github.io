/**
 * Google Drive 동기화 서비스
 * Google Identity Services (GIS) 및 Google Drive API v3 사용
 */
import { CloudStorageInterface, INCOMPLETE_SUFFIX, selectBackupsToDelete } from './CloudStorageInterface';
import { encryptData, decryptData } from '../../utils/crypto';

// 환경 변수에서 Google API 자격증명 로드
const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID;
const API_KEY = import.meta.env.VITE_GOOGLE_API_KEY;

// v1.1: API_KEY는 선택 사항입니다.

const DISCOVERY_DOCS = ['https://www.googleapis.com/discovery/v1/apis/drive/v3/rest'];
const SCOPES = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = 'MmtmBackup';
const BACKUP_FILE_PREFIX = 'Mmtm_backup_';
const MAX_BACKUPS_TO_KEEP = 20; // 유지할 최대 백업 개수

/**
 * Drive multipart 업로드 본문을 바이트로 만듭니다 (메타데이터 → 파일 순서의 multipart/related).
 * FormData + Blob 으로 보내면 브라우저가 Blob 을 다시 읽어야 해서, iOS 에서 읽기에 실패할 수 있습니다.
 * @param {Object} metadata - 파일 메타데이터 (mimeType 포함)
 * @param {Uint8Array} fileBytes - 파일 내용
 * @returns {{ body: Uint8Array, contentType: string }}
 */
function buildMultipartBody(metadata, fileBytes) {
  const boundary = `mmtm_${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const head = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: ${metadata.mimeType}\r\n\r\n`
  );
  const tail = encoder.encode(`\r\n--${boundary}--`);

  const body = new Uint8Array(head.length + fileBytes.length + tail.length);
  body.set(head, 0);
  body.set(fileBytes, head.length);
  body.set(tail, head.length + fileBytes.length);

  return { body, contentType: `multipart/related; boundary=${boundary}` };
}

class GoogleDriveService extends CloudStorageInterface {
  constructor() {
    super();
    this.tokenClient = null;
    this.accessToken = null;
    this.tokenExpiresAt = null; // 토큰 만료 시간
    this.gapiInited = false;
    this.gisInited = false;
    this.initPromise = null; // 초기화 Promise를 저장하여 중복 실행 방지
    // v1.1: 메서드 동기화 문제 해결을 위한 리빌드 트리거

    // 이벤트 리스너를 위한 콜백 배열
    this.authListeners = [];

    // 암호화 관련 설정
    this.encryptionPassword = null;
  }

  /**
   * 저장소 제공자 이름
   * @returns {string}
   */
  get providerName() {
    return 'Google Drive';
  }

  /**
   * 암호화 비밀번호 설정
   * @param {string|null} password
   */
  setEncryptionPassword(password) {
    this.encryptionPassword = password;
  }

  /**
   * 현재 설정된 암호화 비밀번호 조회
   * @returns {string|null}
   */
  getEncryptionPassword() {
    return this.encryptionPassword;
  }

  /**
   * Google API 및 GIS 클라이언트 초기화
   * @returns {Promise<void>}
   */
  async initClient() {
    if (!CLIENT_ID) {
      throw new Error('[GoogleDriveService] VITE_GOOGLE_CLIENT_ID 환경변수가 설정되지 않았습니다. .env 파일을 확인해주세요.');
    }

    // 이미 초기화가 진행 중이거나 완료되었다면, 해당 Promise를 재사용
    if (this.initPromise) {
      return this.initPromise;
    }

    try {
      // Promise를 this.initPromise에 할당하여 중복 실행을 막음
      this.initPromise = Promise.all([
        this.loadGapiScript(),
        this.loadGisScript()
      ]);

      await this.initPromise;
      console.log('Google API scripts loaded');
    } catch (error) {
      console.error('Failed to load Google API scripts:', error);
      this.initPromise = null; // 실패 시 다시 시도할 수 있도록 초기화
      throw error;
    }
  }

  /**
   * GAPI 스크립트 로드 및 초기화
   */
  async loadGapiScript() {
    return new Promise((resolve, reject) => {
      if (window.gapi) {
        this.initGapiClient().then(resolve).catch(reject);
        return;
      }

      const script = document.createElement('script');
      script.src = 'https://apis.google.com/js/api.js';
      script.async = true;
      script.defer = true;
      script.onload = async () => {
        try {
          await this.initGapiClient();
          resolve();
        } catch (err) {
          reject(err);
        }
      };
      script.onerror = () => reject(new Error('GAPI script failed to load'));
      document.body.appendChild(script);
    });
  }

  /**
   * GAPI 클라이언트 설정
   */
  async initGapiClient() {
    return new Promise((resolve, reject) => {
      window.gapi.load('client', async () => {
        try {
          const config = {
            discoveryDocs: DISCOVERY_DOCS,
          };
          // API Key가 있는 경우에만 포함
          if (API_KEY) {
            config.apiKey = API_KEY;
          }

          await window.gapi.client.init(config);
          this.gapiInited = true;
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  /**
   * GIS 스크립트 로드 및 초기화
   */
  async loadGisScript() {
    return new Promise((resolve, reject) => {
      if (window.google?.accounts?.oauth2) {
        this.initGisClient();
        resolve();
        return;
      }

      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload = () => {
        this.initGisClient();
        resolve();
      };
      script.onerror = () => reject(new Error('GIS script failed to load'));
      document.body.appendChild(script);
    });
  }

  /**
   * GIS 토큰 클라이언트 설정
   */
  initGisClient() {
    // signIn Promise를 해결/거부하기 위한 변수
    let resolvePromise, rejectPromise;

    this.tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: SCOPES,
      callback: (response) => {
        if (response.error !== undefined) {
          console.error('Auth error:', response);
          if (rejectPromise) rejectPromise(response);
          return;
        }
        this.accessToken = response.access_token;
        // GIS는 expires_in (초)를 반환. 만료 시각을 타임스탬프로 저장.
        // 약간의 여유 시간 (60초)을 둠.
        this.tokenExpiresAt = Date.now() + (response.expires_in - 60) * 1000;

        // gapi client에도 토큰 설정 (필수)
        if (window.gapi && window.gapi.client) {
          window.gapi.client.setToken(response);
        }

        this.notifyAuthListeners(true);
        if (resolvePromise) resolvePromise();
      },
    });
    this.gisInited = true;
    // signIn에서 사용할 수 있도록 Promise 핸들러를 노출
    this.setPromiseHandlers = (resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    };
  }

  /**
   * 사용자가 현재 인증 상태인지 확인 (토큰 유효성 검사)
   * @returns {boolean}
   */
  get isAuthenticated() {
    return this.accessToken && Date.now() < this.tokenExpiresAt;
  }

  /**
   * 인증 상태 변경 리스너 등록
   * @param {Function} callback
   * @returns {Function} An unsubscribe function
   */
  onAuthChange(callback) {
    this.authListeners.push(callback);
    // 현재 상태 즉시 전달
    callback(this.isAuthenticated);

    // 구독 취소 함수를 반환합니다.
    return () => {
      this.authListeners = this.authListeners.filter(
        (listener) => listener !== callback
      );
    };
  }

  notifyAuthListeners(status) {
    this.authListeners.forEach(listener => listener(status));
  }

  /**
   * Google 계정 로그인 (토큰 요청)
   * @returns {Promise<void>}
   */
  async signIn() {
    // signIn이 호출되면 무조건 초기화가 선행되어야 함
    await this.initClient();
    // GIS 모델에서는 팝업이 뜹니다.
    return new Promise((resolve, reject) => {
      try {
        // initGisClient에 설정된 콜백이 Promise를 처리하도록 핸들러 설정
        this.setPromiseHandlers(resolve, reject);

        // 토큰이 없거나 만료되었다면 사용자 동의(consent) 팝업을 띄움
        if (!this.isAuthenticated) {
          this.tokenClient.requestAccessToken({ prompt: 'consent' });
        } else {
          // 유효한 토큰이 있으면 추가 팝업 없이 진행
          this.tokenClient.requestAccessToken({ prompt: '' });
        }
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * 세션 복원 시도 (Silent Sign-in)
   * @param {string} email - 로그인 힌트로 사용할 이메일
   * @returns {Promise<boolean>} 성공 여부
   */
  async restoreSession(email) {
    console.log('Attempting to restore session for:', email);
    await this.initClient();

    return new Promise((resolve) => {
      try {
        // 성공/실패 처리를 위한 임시 핸들러 설정
        const originalCallback = this.tokenClient.callback;

        // 일회성 콜백으로 대체하여 silent sign-in 결과 처리
        this.tokenClient.callback = (response) => {
          // 원래 콜백 복구 (다른 로그인 시도를 위해)
          this.tokenClient.callback = originalCallback;

          if (response.error) {
            console.log('Silent sign-in failed:', response.error);
            resolve(false);
            return;
          }

          // 성공 처리 로직 (signIn과 동일)
          this.accessToken = response.access_token;
          this.tokenExpiresAt = Date.now() + (response.expires_in - 60) * 1000;

          if (window.gapi && window.gapi.client) {
            window.gapi.client.setToken(response);
          }

          this.notifyAuthListeners(true);
          resolve(true);
        };

        // prompt: ''를 사용하여 사용자 상호작용 없이 토큰 요청
        this.tokenClient.requestAccessToken({
          prompt: '',
          login_hint: email
        });

      } catch (err) {
        console.error('Error during restoreSession:', err);
        resolve(false);
      }
    });
  }

  /**
   * Google 계정 로그아웃
   * GIS에서는 명시적인 로그아웃 API가 없으므로 토큰을 폐기합니다.
   * @returns {Promise<void>}
   */
  async signOut() {
    // 로그아웃 전 gapi 클라이언트가 초기화되었는지 확인합니다.
    await this.initClient();

    if (this.accessToken) {
      window.google.accounts.oauth2.revoke(this.accessToken, () => {
        console.log('Token revoked');
      });
    }

    this.accessToken = null;
    this.tokenExpiresAt = null; // 토큰 만료 시간 초기화
    window.gapi.client.setToken(null);
    this.notifyAuthListeners(false);
  }

  /**
   * 현재 로그인 사용자 정보 가져오기
   * Drive API를 통해 사용자 정보를 가져옵니다.
   * @returns {Promise<Object|null>}
   */
  async getCurrentUser() {
    // initClient가 아직 호출되지 않았다면 여기서 호출
    await this.initClient();
    if (!this.isAuthenticated) return null;

    try {
      const response = await window.gapi.client.drive.about.get({
        fields: 'user'
      });

      const user = response.result.user;
      return {
        name: user.displayName,
        email: user.emailAddress,
        imageUrl: user.photoLink
      };
    } catch (error) {
      console.error('Error getting user info:', error);
      return null;
    }
  }

  /**
   * 백업 폴더 찾기 또는 생성
   * @returns {Promise<string>} 폴더 ID
   */
  async findOrCreateFolder() {
    // initClient가 아직 호출되지 않았다면 여기서 호출
    await this.initClient();
    if (!this.isAuthenticated) {
      throw new Error('로그인이 필요합니다.');
    }

    // 기존 폴더 검색
    const response = await window.gapi.client.drive.files.list({
      q: `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
      fields: 'files(id, name)',
      spaces: 'drive'
    });

    if (response.result.files && response.result.files.length > 0) {
      this.folderId = response.result.files[0].id;
      return this.folderId;
    }

    // 폴더 생성
    const createResponse = await window.gapi.client.drive.files.create({
      resource: {
        name: FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder',
      },
      fields: 'id',
    });

    this.folderId = createResponse.result.id;
    return this.folderId;
  }

  /**
   * 동기화 파일의 메타데이터(ID, 수정 시간 등)를 가져옵니다.
   * @returns {Promise<Object|null>} 파일 메타데이터 또는 null
   */
  async getSyncFileMetadata() {
    // initClient가 아직 호출되지 않았다면 여기서 호출
    await this.initClient();
    // 가장 최신 백업 파일을 찾아 메타데이터를 반환합니다.
    const files = await this.listBackupFiles();
    if (files.length > 0) {
      return files[0];
    }
    return null;
  }

  /**
   * 새 백업 파일을 Google Drive에 업로드합니다.
   * @param {Uint8Array} zipBytes - 업로드할 파일 바이트
   * @param {Object} appProperties - 파일에 저장할 메타데이터 (버전 정보 등)
   * @param {function(number): void} onProgress - 진행률 콜백 (0-100)
   * @returns {Promise<{file: Object, status: string}>} 업로드 결과 (updated, skipped, created)
   */
  async syncToGoogleDrive(zipBytes, appProperties = {}, onProgress = null) {
    await this.initClient();
    if (!this.isAuthenticated) {
      throw new Error('로그인이 필요합니다.');
    }

    if (!this.folderId) {
      await this.findOrCreateFolder();
    }

    const now = new Date();
    const timestamp = now.toISOString().replace(/[:.]/g, '-');
    let uploadBytes = zipBytes;
    let finalAppProperties = { ...appProperties };
    let fileExtension = 'zip';

    // 암호화가 활성화된 경우
    if (this.encryptionPassword) {
      try {
        uploadBytes = new Uint8Array(await encryptData(zipBytes, this.encryptionPassword));

        finalAppProperties.isEncrypted = 'true';
        fileExtension = 'enc';
        console.log('데이터가 암호화되어 업로드됩니다.');
      } catch (err) {
        throw new Error('백업 암호화 중 오류 발생: ' + err.message);
      }
    }

    const suffix = appProperties.missingImageCount > 0 ? INCOMPLETE_SUFFIX : '';
    const fileName = `${BACKUP_FILE_PREFIX}${timestamp}${suffix}.${fileExtension}`;

    const metadata = {
      name: fileName,
      mimeType: this.encryptionPassword ? 'application/octet-stream' : 'application/zip',
      parents: [this.folderId],
      appProperties: finalAppProperties,
    };

    // fields 를 적지 않으면 응답에 modifiedTime 이 없어 마지막 동기화 시각을 갱신할 수 없다
    const path = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size,createdTime,modifiedTime';
    const method = 'POST';

    const { body, contentType } = buildMultipartBody(metadata, uploadBytes);

    // XHR 은 업로드 진행률(onProgress)을 받기 위해 쓴다. 비동기 준비는 위에서 끝내고
    // 콜백만 Promise 로 감싼다
    return new Promise((resolve, reject) => {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open(method, path);
        xhr.setRequestHeader('Authorization', `Bearer ${this.accessToken}`);
        xhr.setRequestHeader('Content-Type', contentType);

        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable && onProgress) {
            const percent = (event.loaded / event.total) * 100;
            onProgress(percent);
          }
        };

        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            const result = JSON.parse(xhr.responseText);
            const status = 'created'; // 버전 관리 시스템에서는 항상 새 파일을 생성합니다.
            // 업로드 성공 후 오래된 백업 정리
            this.deleteOldBackups().then(() => {
              resolve({ file: result, status });
            });
          } else {
            const errorBody = JSON.parse(xhr.responseText);
            const errorMessage = errorBody.error?.message || xhr.statusText;
            reject(new Error(`Google Drive 업로드 실패: ${errorMessage}`));
          }
        };

        xhr.onerror = () => {
          reject(new Error('네트워크 오류로 업로드에 실패했습니다.'));
        };

        xhr.send(body);
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * 동기화 파일 데이터 가져오기 (복호화 포함)
   * @returns {Promise<ArrayBuffer|null>} 동기화 데이터 ZIP 파일의 ArrayBuffer 또는 null
   */
  async getSyncData() {
    await this.initClient();
    if (!this.isAuthenticated) {
      throw new Error('로그인이 필요합니다.');
    }

    const syncFile = (await this.listBackupFiles())[0]; // 가장 최신 파일

    if (!syncFile) {
      return null;
    }

    // [수정] 서비스 워커 간섭을 피하기 위해 fetch 사용 (cache: 'no-store' 추가)
    const response = await fetch(
      `https://www.googleapis.com/drive/v3/files/${syncFile.id}?alt=media`,
      {
        headers: { Authorization: `Bearer ${this.accessToken}` },
        cache: 'no-store'
      }
    );

    if (!response.ok) {
      throw new Error('파일 다운로드 실패 (Fetch): ' + response.statusText);
    }

    let blob = await response.blob();

    // 암호화된 파일인지 확인 및 복호화
    if (syncFile.appProperties && syncFile.appProperties.isEncrypted === 'true') {
      if (!this.encryptionPassword) {
        // 비밀번호가 없으면 UI에서 처리할 수 있도록 특정 에러 객체 반환
        const error = new Error('암호화된 백업입니다. 설정에서 비밀번호를 입력해주세요.');
        error.code = 'PASSWORD_REQUIRED';
        error.fileId = syncFile.id;
        throw error;
      }

      try {
        console.log('암호화된 백업을 복호화합니다...');
        const arrayBuffer = await blob.arrayBuffer();
        const decryptedBuffer = await decryptData(arrayBuffer, this.encryptionPassword);
        blob = new Blob([decryptedBuffer], { type: 'application/zip' });
      } catch {
        const error = new Error('복호화 실패: 비밀번호가 틀렸거나 파일이 손상되었습니다.');
        error.code = 'DECRYPTION_FAILED';
        throw error;
      }
    }

    return { ...syncFile, blob };
  }

  /**
   * 백업 파일 목록 조회
   * @returns {Promise<Array>}
   */
  async listBackupFiles() {
    // initClient가 아직 호출되지 않았다면 여기서 호출
    await this.initClient();
    if (!this.isAuthenticated) {
      throw new Error('로그인이 필요합니다.');
    }
    if (!this.folderId) {
      await this.findOrCreateFolder();
    }

    const response = await window.gapi.client.drive.files.list({
      q: `name contains '${BACKUP_FILE_PREFIX}' and '${this.folderId}' in parents and trashed=false`,
      fields: 'files(id, name, createdTime, size, modifiedTime, appProperties)',
      orderBy: 'createdTime desc', // 최신순으로 정렬
      spaces: 'drive',
    });

    return response.result.files || [];
  }

  /**
   * 백업 파일 다운로드 및 복원
   * @param {string} fileId - 파일 ID
   * @param {Function} onProgress - 진행률 콜백 (percent)
   * @returns {Promise<Object>} 복원할 데이터
   */
  async restoreFromGoogleDrive(fileId, onProgress = null) {
    // initClient가 아직 호출되지 않았다면 여기서 호출
    await this.initClient();
    if (!this.isAuthenticated) {
      throw new Error('로그인이 필요합니다.');
    }

    if (onProgress) onProgress(10);

    // 암호화 여부 확인을 위해 메타데이터 먼저 조회 (불필요한 다운로드 방지)
    let appProperties = null;
    try {
      const metadataResp = await window.gapi.client.drive.files.get({
        fileId: fileId,
        fields: 'appProperties'
      });
      appProperties = metadataResp.result.appProperties;
    } catch (e) {
      console.warn('메타데이터 조회 실패, 일반 파일로 처리합니다:', e);
    }

    if (appProperties && appProperties.isEncrypted === 'true' && !this.encryptionPassword) {
      const error = new Error('암호화된 백업입니다. 설정에서 비밀번호를 입력해주세요.');
      error.code = 'PASSWORD_REQUIRED';
      error.fileId = fileId;
      throw error;
    }

    if (onProgress) onProgress(30);

    // fetch를 사용하여 다운로드 (cache: 'no-store' 옵션으로 서비스 워커 및 브라우저 캐시 우회)
    const response = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
      {
        headers: { Authorization: `Bearer ${this.accessToken}` },
        cache: 'no-store'
      }
    );

    if (!response.ok) {
      throw new Error('파일 다운로드 실패 (Fetch): ' + response.statusText);
    }

    if (onProgress) onProgress(80);

    let blob = await response.blob();

    if (appProperties && appProperties.isEncrypted === 'true') {
      const arrayBuffer = await blob.arrayBuffer();
      const decryptedBuffer = await decryptData(arrayBuffer, this.encryptionPassword);
      blob = new Blob([decryptedBuffer], { type: 'application/zip' });
    }

    if (onProgress) onProgress(100);

    return { blob };
  }

  /**
   * 백업 파일 삭제
   * @param {string} fileId - 파일 ID
   * @returns {Promise<void>}
   */
  async deleteBackupFile(fileId) {
    // initClient가 아직 호출되지 않았다면 여기서 호출
    await this.initClient();
    if (!this.isAuthenticated) {
      throw new Error('로그인이 필요합니다.');
    }

    await window.gapi.client.drive.files.delete({
      fileId: fileId
    });
  }

  /**
   * 오래된 백업 파일을 자동으로 삭제하여 저장 공간을 관리합니다.
   * @returns {Promise<void>}
   */
  async deleteOldBackups() {
    try {
      const files = await this.listBackupFiles();
      const filesToDelete = selectBackupsToDelete(files, MAX_BACKUPS_TO_KEEP);
      if (filesToDelete.length > 0) {
        console.log(`자동 정리: ${filesToDelete.length}개의 오래된 백업을 삭제합니다.`);

        await Promise.all(filesToDelete.map(file => this.deleteBackupFile(file.id)));
      }
    } catch (error) {
      console.error('오래된 백업 파일 자동 삭제 실패:', error);
      // 이 에러는 전체 동기화 흐름을 막지 않도록 처리
    }
  }

  /**
   * 파일 크기를 읽기 쉬운 형식으로 변환
   * @param {number} bytes 
   * @returns {string}
   */
  static formatFileSize(bytes) {
    if (!bytes) return '0 B';

    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));

    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
  }

  /**
   * 날짜를 읽기 쉬운 형식으로 변환
   * @param {string} isoString 
   * @returns {string}
   */
  static formatDate(isoString) {
    const date = new Date(isoString);
    return date.toLocaleString('ko-KR', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  // CloudStorageInterface 준수를 위한 메서드 별칭
  async uploadBackup(zipBytes, metadata, onProgress) {
    return this.syncToGoogleDrive(zipBytes, metadata, onProgress);
  }

  async downloadBackup(fileId, onProgress) {
    return this.restoreFromGoogleDrive(fileId, onProgress);
  }

  async deleteBackup(fileId) {
    return this.deleteBackupFile(fileId);
  }
}

// 싱글톤 인스턴스 export
export const googleDriveService = new GoogleDriveService();
