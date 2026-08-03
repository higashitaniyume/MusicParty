export namespace config {
	
	export class AppConfig {
	    serverIp: string;
	    serverPort: string;
	    baseUrl: string;
	    adminPassword: string;
	    authorName: string;
	    backWords: string;
	    neteaseCookie: string;
	    neteaseQuality: string;
	    neteaseEnabled: boolean;
	    biliCookie: string;
	    bilibiliEnabled: boolean;
	    queueMaxSize: number;
	    queueHistorySize: number;
	    queueMaxUserSongs: number;
	    maxPlaylistImportSize: number;
	    chatMaxHistorySize: number;
	    chatMinIntervalMs: number;
	    chatMaxMessageLength: number;
	    cacheMaxSize: string;
	    authRateLimitEnabled: boolean;
	    authMaxAttempts: number;
	    authWindowSeconds: number;
	    authBlockDuration: number;
	    autoStart: boolean;
	
	    static createFrom(source: any = {}) {
	        return new AppConfig(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.serverIp = source["serverIp"];
	        this.serverPort = source["serverPort"];
	        this.baseUrl = source["baseUrl"];
	        this.adminPassword = source["adminPassword"];
	        this.authorName = source["authorName"];
	        this.backWords = source["backWords"];
	        this.neteaseCookie = source["neteaseCookie"];
	        this.neteaseQuality = source["neteaseQuality"];
	        this.neteaseEnabled = source["neteaseEnabled"];
	        this.biliCookie = source["biliCookie"];
	        this.bilibiliEnabled = source["bilibiliEnabled"];
	        this.queueMaxSize = source["queueMaxSize"];
	        this.queueHistorySize = source["queueHistorySize"];
	        this.queueMaxUserSongs = source["queueMaxUserSongs"];
	        this.maxPlaylistImportSize = source["maxPlaylistImportSize"];
	        this.chatMaxHistorySize = source["chatMaxHistorySize"];
	        this.chatMinIntervalMs = source["chatMinIntervalMs"];
	        this.chatMaxMessageLength = source["chatMaxMessageLength"];
	        this.cacheMaxSize = source["cacheMaxSize"];
	        this.authRateLimitEnabled = source["authRateLimitEnabled"];
	        this.authMaxAttempts = source["authMaxAttempts"];
	        this.authWindowSeconds = source["authWindowSeconds"];
	        this.authBlockDuration = source["authBlockDuration"];
	        this.autoStart = source["autoStart"];
	    }
	}

}

