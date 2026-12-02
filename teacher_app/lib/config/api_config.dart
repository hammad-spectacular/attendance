class ApiConfig {
  static const String baseUrl = String.fromEnvironment(
    'API_BASE_URL',
    defaultValue: 'http://localhost:3000',
  );

  static String get loginUrl => '$baseUrl/api/auth/login';
  static String get changePasswordUrl => '$baseUrl/api/auth/change-password';
  static String get teacherCheckInUrl => '$baseUrl/api/attendance/teacher/checkin';
  static String get teacherAttendanceHistoryUrl => '$baseUrl/api/attendance/teacher/me';
}
