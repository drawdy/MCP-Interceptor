import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

import { EventEmitter } from './EventEmitter.js';
import { PluginRegistry } from './PluginRegistry.js';
import { SSEPlugin } from '../plugins/sse/SSEPlugin.js';
import { WebSocketPlugin } from '../plugins/websocket/WebSocketPlugin.js';
import { StreamableHttpPlugin } from '../plugins/streamable-http/StreamableHttpPlugin.js';
import type { ClientConfig, ConnectionRequest } from '../types/config.js';
import { DEFAULT_CLIENT_CONFIG } from '../types/config.js';
import type { TransportType, ITransportPlugin, PluginConfig } from '../types/plugin.js';
import type { Primitive, NormalizedTool, PrimitivesResponse } from '../types/primitives.js';
import type { AllEvents } from '../types/events.js';
import { normalizeAuthToken, sanitizePluginConfigForLogging } from '../utils/auth.js';
import { createLogger } from '@extension/shared/lib/logger';

/**
 * Classify expected transient failures while establishing an MCP connection.
 *
 * These errors still propagate to callers and update connection state; only
 * their log severity changes from ERROR to WARN. Configuration, protocol,
 * initialization, and tool execution failures remain errors.
 */
export function isExpectedConnectionFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return [
    /failed to fetch/i,
    /fetch failed/i,
    /networkerror/i,
    /network request failed/i,
    /network error/i,
    /load failed/i,
    /connection refused/i,
    /connection failed/i,
    /connection reset/i,
    /econnrefused/i,
    /econnreset/i,
    /ehostunreach/i,
    /enotfound/i,
    /etimedout/i,
    /err_connection_[a-z_]+/i,
    /server unavailable/i,
    /could not connect/i,
    /timeout/i,
    /connection timeout/i,
    /reconnection timeout/i,
    /timed out/i,
  ].some(pattern => pattern.test(message));
}

const logger = createLogger('McpClient');

export class McpClient extends EventEmitter<AllEvents> {
  private registry: PluginRegistry;
  private config: ClientConfig;
  private client: Client | null = null;
  private activePlugin: ITransportPlugin | null = null;
  private activeTransport: Transport | null = null;
  private activeUri: string | null = null;
  private activeAuthToken: string = '';
  private isConnectedFlag: boolean = false;
  private connectionPromise: Promise<void> | null = null;
  private healthCheckTimer: NodeJS.Timeout | null = null;
  private primitivesCache: PrimitivesResponse | null = null;
  private primitivesCacheTime: number = 0;
  private readonly CACHE_TTL = 300000; // 5 minutes

  constructor(config: Partial<ClientConfig> = {}) {
    super();

    this.config = {
      ...DEFAULT_CLIENT_CONFIG,
      ...config,
      global: {
        ...DEFAULT_CLIENT_CONFIG.global,
        ...config.global,
      },
      plugins: {
        ...DEFAULT_CLIENT_CONFIG.plugins,
        ...config.plugins,
      },
    };

    this.registry = new PluginRegistry();

    // Forward registry events
    this.registry.on('registry:plugin-registered', data => {
      this.emit('registry:plugin-registered', data);
    });

    this.registry.on('registry:plugins-loaded', data => {
      this.emit('registry:plugins-loaded', data);
    });

    logger.debug('[McpClient] Initialized with config:', {
      ...this.config,
      plugins: {
        sse: sanitizePluginConfigForLogging(this.config.plugins.sse),
        websocket: sanitizePluginConfigForLogging(this.config.plugins.websocket),
        'streamable-http': sanitizePluginConfigForLogging(this.config.plugins['streamable-http']),
      },
    });
    this.emit('client:initialized', { config: this.config });
  }

  async initialize(): Promise<void> {
    try {
      logger.debug('[McpClient] Loading default plugins...');
      await this.registry.loadDefaultPlugins();
      logger.debug('[McpClient] Initialization complete');
    } catch (error) {
      logger.error('[McpClient] Initialization failed:', error);
      logger.debug('[McpClient] Attempting manual plugin registration as fallback...');

      try {
        // Try manual registration as fallback for Service Worker environments
        await this.manualPluginRegistration();
        logger.debug('[McpClient] Manual plugin registration successful');
      } catch (fallbackError) {
        logger.error('[McpClient] Manual plugin registration also failed:', fallbackError);
        throw error; // Throw original error
      }
    }
  }

  private async manualPluginRegistration(): Promise<void> {
    // Use static imports that are available at module level
    await this.registry.register(new SSEPlugin());
    await this.registry.register(new WebSocketPlugin());
    await this.registry.register(new StreamableHttpPlugin());

    logger.debug('[McpClient] Manual plugin registration completed');
  }

  async connect(request: ConnectionRequest): Promise<void> {
    const requestedToken = normalizeAuthToken(
      request.config?.authToken ?? this.config.plugins[request.type]?.authToken,
    );
    const matchesCurrentConnection =
      this.activePlugin?.metadata.transportType === request.type &&
      this.activeUri === request.uri &&
      this.activeAuthToken === requestedToken;

    // If same connection type, URI, and token and already connected, skip
    if (this.isConnectedFlag && matchesCurrentConnection) {
      logger.debug(`Already connected via ${request.type}, skipping`);
      return;
    }

    // If there's a connection in progress, wait for it and check if it matches
    if (this.connectionPromise) {
      logger.debug('[McpClient] Connection already in progress, waiting...');
      try {
        await this.connectionPromise;
        if (
          this.isConnectedFlag &&
          this.activePlugin?.metadata.transportType === request.type &&
          this.activeUri === request.uri &&
          this.activeAuthToken === requestedToken
        ) {
          logger.debug('[McpClient] Existing connection matches request');
          return;
        }
      } catch (error) {
        logger.debug('[McpClient] Previous connection failed, starting new one');
        // Clear the failed promise to allow new connection
        this.connectionPromise = null;
      }
    }

    // Disconnect from current connection if switching transport, URI, or token
    if (this.isConnectedFlag) {
      logger.debug(`Reconnecting from ${this.activePlugin?.metadata.transportType} to ${request.type}`);
      await this.disconnect();
    }

    this.connectionPromise = this.performConnection(request);

    try {
      await this.connectionPromise;
    } finally {
      this.connectionPromise = null;
    }
  }

  private async performConnection(request: ConnectionRequest): Promise<void> {
    const { uri, type, config: pluginConfig } = request;

    try {
      logger.debug(`Connecting to ${uri} via ${type}`);
      this.emit('client:connecting', { uri, type });

      // Disconnect from current connection if exists
      if (this.isConnectedFlag) {
        await this.disconnect();
      }

      // Get the plugin configuration
      const finalConfig: PluginConfig = {
        ...this.config.plugins[type],
        ...pluginConfig,
      };

      // Get and initialize the plugin
      const plugin = await this.registry.getInitializedPlugin(type, finalConfig);

      if (!plugin.isSupported(uri)) {
        throw new Error(`Plugin ${type} does not support URI: ${uri}`);
      }

      // Get transport from plugin (plugin creates but doesn't connect)
      const transport = await plugin.connect(uri);

      // Set up disconnection callback for WebSocket plugin
      if (type === 'websocket' && 'setDisconnectionCallback' in plugin) {
        (plugin as any).setDisconnectionCallback((reason: string, code?: number, details?: string) => {
          logger.debug(`WebSocket disconnection detected: ${reason} (code: ${code})`);

          // Mark as disconnected immediately
          this.isConnectedFlag = false;

          // Emit disconnection event with details
          this.emit('connection:status-changed', {
            isConnected: false,
            type: 'websocket',
            error: `WebSocket disconnected: ${reason}${code ? ` (code: ${code})` : ''}${details ? ` - ${details}` : ''}`,
          });

          // Clean up connection state
          this.cleanup().catch(error => {
            logger.error('[McpClient] Error during cleanup after WebSocket disconnection:', error);
          });
        });
      }

      // Create MCP client
      this.client = new Client(
        {
          name: `mcp-client-${type}`,
          version: '1.0.0',
        },
        {
          capabilities: {},
          // MV3 disallows the dynamic code generation used by the default AJV provider.
          jsonSchemaValidator: new CfWorkerJsonSchemaValidator({
            draft: '2020-12',
            shortcircuit: false,
          }),
        },
      );

      // Set up logging notification handler
      this.client.setNotificationHandler(LoggingMessageNotificationSchema, notification => {
        logger.debug(`Server log:`, notification.params.data);
      });

      // Connect client to transport (this will start the transport)
      logger.debug(`Starting MCP client connection to transport...`);

      // Add timeout to prevent hanging
      const connectionTimeout = 30000; // 30 seconds
      const connectionPromise = this.client.connect(transport);
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`MCP client connection timeout after ${connectionTimeout}ms`));
        }, connectionTimeout);
      });

      try {
        await Promise.race([connectionPromise, timeoutPromise]);
      } finally {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
        }
      }
      logger.debug(`MCP client connected successfully`);

      // Store connection state
      this.activePlugin = plugin;
      this.activeTransport = transport;
      this.activeUri = uri;
      this.activeAuthToken = normalizeAuthToken(finalConfig.authToken);
      this.isConnectedFlag = true;

      // Clear cache on new connection
      this.clearPrimitivesCache();

      // Start health monitoring
      this.startHealthMonitoring();

      logger.debug(`Successfully connected via ${type}`);
      this.emit('client:connected', { uri, type });
      this.emit('connection:status-changed', {
        isConnected: true,
        type,
        error: undefined,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (isExpectedConnectionFailure(error)) {
        logger.warn('MCP server is temporarily unreachable; connection can be retried:', error);
      } else {
        logger.error('MCP connection failed due to a non-transient error:', error);
      }

      // Clean up partial connection state
      await this.cleanup();

      this.emit('client:error', {
        error: error instanceof Error ? error : new Error(errorMessage),
        context: 'connection',
      });
      this.emit('connection:status-changed', {
        isConnected: false,
        type,
        error: errorMessage,
      });

      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (!this.isConnectedFlag) {
      logger.debug('[McpClient] Already disconnected');
      return;
    }

    const currentType = this.activePlugin?.metadata.transportType;
    logger.debug(`Disconnecting from ${currentType || 'unknown'}`);

    if (currentType) {
      this.emit('client:disconnecting', { type: currentType });
    }

    try {
      await this.cleanup();
      logger.debug('[McpClient] Disconnected successfully');

      if (currentType) {
        this.emit('client:disconnected', { type: currentType });
      }
      this.emit('connection:status-changed', {
        isConnected: false,
        type: currentType || null,
      });
    } catch (error) {
      logger.error('[McpClient] Error during disconnect:', error);
      this.emit('client:error', {
        error: error instanceof Error ? error : new Error(String(error)),
        context: 'disconnect',
      });
    }
  }

  private async cleanup(): Promise<void> {
    // Stop health monitoring
    this.stopHealthMonitoring();

    // Close client connection
    if (this.client) {
      try {
        await this.client.close();
      } catch (error) {
        logger.warn('[McpClient] Error closing client:', error);
      }
      this.client = null;
    }

    // Disconnect plugin
    if (this.activePlugin) {
      try {
        await this.activePlugin.disconnect();
      } catch (error) {
        logger.warn('[McpClient] Error disconnecting plugin:', error);
      }
      this.activePlugin = null;
    }

    this.activeTransport = null;
    this.activeUri = null;
    this.activeAuthToken = '';
    this.isConnectedFlag = false;
    this.clearPrimitivesCache();
  }

  async callTool(toolName: string, args: Record<string, any>, adapterName?: string): Promise<any> {
    if (!this.isConnectedFlag || !this.activePlugin || !this.client) {
      throw new Error('Not connected to any MCP server');
    }

    const startTime = Date.now();
    this.emit('tool:call-started', { toolName, args });

    try {
      logger.debug(`Calling tool: ${toolName}`);
      const result = await this.activePlugin.callTool(this.client, toolName, args);

      const duration = Date.now() - startTime;
      this.emit('tool:call-completed', { toolName, result, duration });

      return result;
    } catch (error) {
      const duration = Date.now() - startTime;
      const toolError = error instanceof Error ? error : new Error(String(error));

      this.emit('tool:call-failed', { toolName, error: toolError, duration });

      // Check if connection is still healthy after error
      if (!(await this.isHealthy())) {
        this.isConnectedFlag = false;
        this.emit('connection:status-changed', {
          isConnected: false,
          type: this.activePlugin?.metadata.transportType || null,
          error: 'Connection lost during tool call',
        });
      }

      throw toolError;
    }
  }

  async getPrimitives(forceRefresh: boolean = false): Promise<PrimitivesResponse> {
    if (!this.isConnectedFlag || !this.activePlugin || !this.client) {
      throw new Error('Not connected to any MCP server');
    }

    // Check cache first
    if (!forceRefresh && this.primitivesCache && this.isCacheValid()) {
      logger.debug('[McpClient] Returning cached primitives');
      return this.primitivesCache;
    }

    try {
      logger.debug('[McpClient] Fetching primitives from server...');
      const primitives = await this.activePlugin.getPrimitives(this.client);

      // Normalize tools
      const tools = this.normalizeTools(primitives.filter(p => p.type === 'tool'));
      const resources = primitives.filter(p => p.type === 'resource').map(p => p.value);
      const prompts = primitives.filter(p => p.type === 'prompt').map(p => p.value);

      const response: PrimitivesResponse = {
        tools,
        resources,
        prompts,
        timestamp: Date.now(),
      };

      // Cache the response
      this.primitivesCache = response;
      this.primitivesCacheTime = Date.now();

      // Emit tools update event
      this.emit('tools:list-updated', {
        tools,
        type: this.activePlugin.metadata.transportType,
      });

      logger.debug(`Retrieved ${tools.length} tools, ${resources.length} resources, ${prompts.length} prompts`);
      return response;
    } catch (error) {
      logger.error('[McpClient] Failed to get primitives:', error);

      // Check if connection is still healthy after error
      if (!(await this.isHealthy())) {
        this.isConnectedFlag = false;
        this.emit('connection:status-changed', {
          isConnected: false,
          type: this.activePlugin?.metadata.transportType || null,
          error: 'Connection lost while getting primitives',
        });
      }

      throw error;
    }
  }

  private normalizeTools(toolPrimitives: Primitive[]): NormalizedTool[] {
    return toolPrimitives.map(p => {
      const tool = p.value;
      return {
        name: tool.name,
        description: tool.description || '',
        input_schema: tool.inputSchema || tool.input_schema || {},
        schema: tool.inputSchema
          ? JSON.stringify(tool.inputSchema)
          : tool.input_schema
            ? JSON.stringify(tool.input_schema)
            : '{}',
        ...(tool.uri && { uri: tool.uri }),
        ...(tool.arguments && { arguments: tool.arguments }),
      };
    });
  }

  private clearPrimitivesCache(): void {
    this.primitivesCache = null;
    this.primitivesCacheTime = 0;
  }

  private isCacheValid(): boolean {
    return Date.now() - this.primitivesCacheTime < this.CACHE_TTL;
  }

  async isHealthy(): Promise<boolean> {
    if (!this.isConnectedFlag || !this.activePlugin) {
      return false;
    }

    try {
      return await this.activePlugin.isHealthy();
    } catch (error) {
      logger.warn('[McpClient] Health check failed:', error);
      return false;
    }
  }

  isConnected(): boolean {
    return this.isConnectedFlag && this.activePlugin?.isConnected() === true;
  }

  getConnectionInfo(): {
    isConnected: boolean;
    type: TransportType | null;
    uri: string | null;
    pluginInfo: any;
  } {
    return {
      isConnected: this.isConnectedFlag,
      type: this.activePlugin?.metadata.transportType || null,
      uri: this.activeUri,
      pluginInfo: this.activePlugin?.metadata || null,
    };
  }

  getAvailableTransports(): TransportType[] {
    return this.registry.listAvailable();
  }

  async switchTransport(request: ConnectionRequest): Promise<void> {
    const currentType = this.activePlugin?.metadata.transportType || null;

    if (currentType === request.type) {
      logger.debug(`Already using ${request.type}, reconnecting...`);
    } else {
      logger.debug(`Switching from ${currentType} to ${request.type}`);
      this.emit('client:plugin-switched', { from: currentType, to: request.type });
    }

    await this.connect(request);
  }

  private startHealthMonitoring(): void {
    const interval = this.config.global.healthCheckInterval;
    if (interval <= 0) return;

    this.healthCheckTimer = setInterval(async () => {
      if (!this.isConnectedFlag) {
        this.stopHealthMonitoring();
        return;
      }

      try {
        const healthy = await this.isHealthy();
        const type = this.activePlugin?.metadata.transportType || null;

        if (type) {
          this.emit('connection:health-check', {
            healthy,
            type,
            timestamp: Date.now(),
          });
        }

        if (!healthy) {
          logger.warn(`Health check failed for ${type}`);
          this.isConnectedFlag = false;
          this.emit('connection:status-changed', {
            isConnected: false,
            type,
            error: 'Health check failed',
          });
        }
      } catch (error) {
        logger.error('[McpClient] Health check error:', error);
      }
    }, interval);
  }

  private stopHealthMonitoring(): void {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = null;
    }
  }

  getConfig(): ClientConfig {
    return { ...this.config };
  }

  updateConfig(newConfig: Partial<ClientConfig>): void {
    this.config = {
      ...this.config,
      ...newConfig,
      global: {
        ...this.config.global,
        ...newConfig.global,
      },
      plugins: {
        ...this.config.plugins,
        ...newConfig.plugins,
      },
    };

    logger.debug('[McpClient] Configuration updated');
  }
}
