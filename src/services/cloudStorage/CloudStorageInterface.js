/**
 * 클라우드 저장소 서비스의 공통 인터페이스
 * 모든 클라우드 저장소 구현체는 이 인터페이스를 준수해야 합니다.
 */
// 추상 메서드는 구현체가 받을 인자를 시그니처로 보여주기만 하고 쓰지 않는다
/* eslint-disable no-unused-vars */
// 사진이 빠진 백업의 파일명에 붙인다. 목록에서 구분하고 정리할 때 가려내기 위해서다
export const INCOMPLETE_SUFFIX = '_incomplete';

/**
 * 최신순 백업 목록에서 정리할 파일을 고릅니다.
 * 남길 파일이 모두 사진이 빠진 백업이면, 가장 최근의 온전한 백업 하나는 지우지 않습니다.
 * @param {Array<{name: string}>} files - 최신순 백업 목록
 * @param {number} keepCount - 유지할 개수
 * @returns {Array<{name: string}>} 삭제할 파일
 */
export function selectBackupsToDelete(files, keepCount) {
  const isComplete = file => !file.name.includes(INCOMPLETE_SUFFIX);
  const older = files.slice(keepCount);
  const spared = files.slice(0, keepCount).some(isComplete) ? null : older.find(isComplete);
  return older.filter(file => file !== spared);
}

export class CloudStorageInterface {
  /**
   * 클라우드 서비스 클라이언트 초기화
   * @returns {Promise<void>}
   */
  async initClient() {
    throw new Error('initClient() must be implemented');
  }

  /**
   * 사용자 로그인 (OAuth 팝업 등)
   * @returns {Promise<void>}
   */
  async signIn() {
    throw new Error('signIn() must be implemented');
  }

  /**
   * 사용자 로그아웃
   * @returns {Promise<void>}
   */
  async signOut() {
    throw new Error('signOut() must be implemented');
  }

  /**
   * 세션 복원 시도 (Silent Sign-in)
   * @param {string} email - 로그인 힌트로 사용할 이메일
   * @returns {Promise<boolean>} 성공 여부
   */
  async restoreSession(email) {
    throw new Error('restoreSession() must be implemented');
  }

  /**
   * 현재 인증 상태 확인
   * @returns {boolean}
   */
  get isAuthenticated() {
    throw new Error('isAuthenticated getter must be implemented');
  }

  /**
   * 현재 로그인한 사용자 정보 가져오기
   * @returns {Promise<{name: string, email: string, imageUrl?: string}|null>}
   */
  async getCurrentUser() {
    throw new Error('getCurrentUser() must be implemented');
  }

  /**
   * 백업 파일 목록 조회
   * @returns {Promise<Array<{id: string, name: string, createdTime: string, size: number, modifiedTime: string}>>}
   */
  async listBackupFiles() {
    throw new Error('listBackupFiles() must be implemented');
  }

  /**
   * 백업 파일 업로드
   * @param {Uint8Array} zipBytes - 업로드할 ZIP 파일 바이트
   * @param {Object} metadata - 파일 메타데이터 (missingImageCount 가 0 보다 크면 사진이 빠진 백업)
   * @param {Function} onProgress - 진행률 콜백 (0-100)
   * @returns {Promise<{file: Object, status: string}>}
   */
  async uploadBackup(zipBytes, metadata, onProgress) {
    throw new Error('uploadBackup() must be implemented');
  }

  /**
   * 백업 파일 다운로드
   * @param {string} fileId - 파일 ID
   * @param {Function} onProgress - 진행률 콜백
   * @returns {Promise<{blob: Blob}>}
   */
  async downloadBackup(fileId, onProgress) {
    throw new Error('downloadBackup() must be implemented');
  }

  /**
   * 동기화용 최신 파일 메타데이터 조회
   * SyncManager에서 사용
   * @returns {Promise<Object|null>}
   */
  async getSyncFileMetadata() {
    throw new Error('getSyncFileMetadata() must be implemented');
  }

  /**
   * 동기화용 최신 파일 데이터 다운로드
   * SyncManager에서 사용
   * @returns {Promise<{blob: Blob, id: string, modifiedTime: string}|null>}
   */
  async getSyncData() {
    throw new Error('getSyncData() must be implemented');
  }

  /**
   * 백업 파일 삭제
   * @param {string} fileId - 파일 ID
   * @returns {Promise<void>}
   */
  async deleteBackup(fileId) {
    throw new Error('deleteBackup() must be implemented');
  }

  /**
   * 인증 상태 변경 리스너 등록
   * @param {Function} callback - 상태 변경 시 호출될 콜백
   * @returns {Function} 구독 취소 함수
   */
  onAuthChange(callback) {
    throw new Error('onAuthChange() must be implemented');
  }

  /**
   * 저장소 제공자 이름
   * @returns {string}
   */
  get providerName() {
    throw new Error('providerName getter must be implemented');
  }

  /**
   * 암호화 비밀번호 설정
   * @param {string|null} password
   */
  setEncryptionPassword(password) {
    // 기본 구현은 아무것도 하지 않음 (필요한 경우 하위 클래스에서 오버라이드)
  }
}
